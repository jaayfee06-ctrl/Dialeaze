// =========================================================
// CLOUDFLARE R2 CALL RECORDING STORAGE
// =========================================================
//
// Call recordings are stored in Cloudflare R2 instead of
// Supabase Storage. Rows in `browser_call_recordings` keep
// pointing at the file through `file_path`:
//
//   r2:<key>   -> file lives in R2
//   <key>      -> older file that still lives in Supabase
//                 Storage (bucket "call-recordings")
//
// Recordings older than RECORDING_RETENTION_DAYS are deleted
// (file + database row) by a daily cleanup job.
// =========================================================

const crypto = require("crypto");

const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand
} = require("@aws-sdk/client-s3");

const {
    getSignedUrl
} = require("@aws-sdk/s3-request-presigner");


const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET = process.env.R2_BUCKET;

const R2_PREFIX = "r2:";

const SUPABASE_RECORDINGS_BUCKET = "call-recordings";

const RECORDING_RETENTION_DAYS =
    Number(process.env.RECORDING_RETENTION_DAYS) || 30;

const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;


const r2Configured = Boolean(
    R2_ACCOUNT_ID &&
    R2_ACCESS_KEY_ID &&
    R2_SECRET_ACCESS_KEY &&
    R2_BUCKET
);

if (!r2Configured) {
    console.warn(
        "WARNING: R2 is not configured. Set R2_ACCOUNT_ID, " +
        "R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET in .env " +
        "or call recordings cannot be saved."
    );
}


const r2Client = r2Configured
    ? new S3Client({
        region: "auto",
        endpoint:
            `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
            accessKeyId: R2_ACCESS_KEY_ID,
            secretAccessKey: R2_SECRET_ACCESS_KEY
        }
    })
    : null;


function isR2Path(filePath) {
    return String(filePath || "").startsWith(R2_PREFIX);
}

function r2KeyFromPath(filePath) {
    return String(filePath).slice(R2_PREFIX.length);
}


// ---------------------------------------------------------
// Build a storage key: <userId>/<yyyy>/<mm>/recording-<id>.webm
// ---------------------------------------------------------

function buildRecordingKey(userId, mimeType) {
    const now = new Date();

    const year = now.getUTCFullYear();

    const month =
        String(now.getUTCMonth() + 1).padStart(2, "0");

    const extension =
        String(mimeType || "").includes("ogg")
            ? "ogg"
            : String(mimeType || "").includes("mp4")
                ? "m4a"
                : "webm";

    const uniqueId =
        `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

    return `${userId}/${year}/${month}/recording-${uniqueId}.${extension}`;
}


// ---------------------------------------------------------
// Upload a recording to R2. Returns the value to store in
// browser_call_recordings.file_path.
// ---------------------------------------------------------

async function uploadRecordingToR2(key, body, contentType) {
    if (!r2Client) {
        throw new Error("R2 storage is not configured on the server.");
    }

    await r2Client.send(
        new PutObjectCommand({
            Bucket: R2_BUCKET,
            Key: key,
            Body: body,
            ContentType: contentType || "audio/webm"
        })
    );

    return `${R2_PREFIX}${key}`;
}


async function deleteRecordingFromR2(filePath) {
    if (!r2Client) {
        throw new Error("R2 storage is not configured on the server.");
    }

    await r2Client.send(
        new DeleteObjectCommand({
            Bucket: R2_BUCKET,
            Key: r2KeyFromPath(filePath)
        })
    );
}


// ---------------------------------------------------------
// Signed playback URL for an R2 recording (private bucket).
// ---------------------------------------------------------

async function getR2PlaybackUrl(filePath, expiresInSeconds = 3600) {
    if (!r2Client) {
        return null;
    }

    return getSignedUrl(
        r2Client,
        new GetObjectCommand({
            Bucket: R2_BUCKET,
            Key: r2KeyFromPath(filePath)
        }),
        { expiresIn: expiresInSeconds }
    );
}


// ---------------------------------------------------------
// Delete a list of files from the old Supabase bucket.
// ---------------------------------------------------------

async function deleteFromSupabaseStorage(
    supabaseUrl,
    secretKey,
    paths
) {
    if (!paths.length) {
        return;
    }

    const response = await fetch(
        `${supabaseUrl}/storage/v1/object/${SUPABASE_RECORDINGS_BUCKET}`,
        {
            method: "DELETE",
            headers: {
                Authorization: `Bearer ${secretKey}`,
                apikey: secretKey,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ prefixes: paths })
        }
    );

    if (!response.ok) {
        const details = await response.text();

        throw new Error(
            `Supabase storage delete failed (${response.status}): ${details}`
        );
    }
}


// ---------------------------------------------------------
// Delete recordings older than the retention window:
// the file (R2 or Supabase) first, then the database row.
// A row is only removed once its file is gone, so nothing
// is left orphaned if a delete fails; it is retried next run.
// ---------------------------------------------------------

async function cleanupOldRecordings(supabaseUrl, secretKey) {
    const cutoff = new Date(
        Date.now() -
        RECORDING_RETENTION_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();

    const headers = {
        Authorization: `Bearer ${secretKey}`,
        apikey: secretKey,
        Accept: "application/json"
    };

    let totalDeleted = 0;

    // Work in batches so a large backlog does not load at once.
    for (let batch = 0; batch < 50; batch++) {
        const listResponse = await fetch(
            `${supabaseUrl}/rest/v1/browser_call_recordings` +
            `?created_at=lt.${encodeURIComponent(cutoff)}` +
            `&select=id,file_path` +
            `&order=created_at.asc` +
            `&limit=200`,
            { method: "GET", headers }
        );

        const rows = await listResponse.json();

        if (!listResponse.ok) {
            throw new Error(
                `Could not list old recordings: ${JSON.stringify(rows)}`
            );
        }

        if (!Array.isArray(rows) || rows.length === 0) {
            break;
        }

        const deletedIds = [];

        // Files in R2
        for (const row of rows.filter(r => isR2Path(r.file_path))) {
            try {
                await deleteRecordingFromR2(row.file_path);
                deletedIds.push(row.id);
            } catch (error) {
                console.error(
                    "❌ R2 recording delete failed:",
                    row.id,
                    error.message
                );
            }
        }

        // Older files still in Supabase Storage
        const supabaseRows =
            rows.filter(r => r.file_path && !isR2Path(r.file_path));

        if (supabaseRows.length) {
            try {
                await deleteFromSupabaseStorage(
                    supabaseUrl,
                    secretKey,
                    supabaseRows.map(r => r.file_path)
                );
                deletedIds.push(...supabaseRows.map(r => r.id));
            } catch (error) {
                console.error(
                    "❌ Supabase recording delete failed:",
                    error.message
                );
            }
        }

        // Rows without any file
        deletedIds.push(
            ...rows.filter(r => !r.file_path).map(r => r.id)
        );

        if (!deletedIds.length) {
            // Nothing in this batch could be deleted; stop and
            // retry on the next run instead of looping forever.
            break;
        }

        const deleteResponse = await fetch(
            `${supabaseUrl}/rest/v1/browser_call_recordings` +
            `?id=in.(${deletedIds.map(encodeURIComponent).join(",")})`,
            { method: "DELETE", headers }
        );

        if (!deleteResponse.ok) {
            throw new Error(
                `Could not delete recording rows: ${await deleteResponse.text()}`
            );
        }

        totalDeleted += deletedIds.length;

        if (deletedIds.length < rows.length) {
            break;
        }
    }

    console.log(
        `🧹 Recording cleanup: deleted ${totalDeleted} recordings ` +
        `older than ${RECORDING_RETENTION_DAYS} days.`
    );

    return totalDeleted;
}


function startRecordingCleanupSchedule(supabaseUrl, secretKey) {
    if (!supabaseUrl || !secretKey) {
        console.warn(
            "WARNING: Recording cleanup disabled (Supabase secret key missing)."
        );
        return;
    }

    const run = () =>
        cleanupOldRecordings(supabaseUrl, secretKey).catch(error =>
            console.error("❌ Recording cleanup error:", error.message)
        );

    // First run shortly after startup, then once a day.
    setTimeout(run, 60 * 1000);
    setInterval(run, CLEANUP_INTERVAL_MS);
}


module.exports = {
    r2Configured,
    isR2Path,
    buildRecordingKey,
    uploadRecordingToR2,
    deleteRecordingFromR2,
    getR2PlaybackUrl,
    cleanupOldRecordings,
    startRecordingCleanupSchedule,
    RECORDING_RETENTION_DAYS
};
