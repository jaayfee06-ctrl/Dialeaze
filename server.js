const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const axios = require("axios");
const crypto = require("crypto");
const { Safepay } = require("@sfpy/node-sdk");
const path = require("path");


dotenv.config();

// Loaded after dotenv so it can read the R2_* settings.
const r2Recordings = require("./r2-recordings");

const app = express();
const PORT = process.env.PORT || 3000;

// =========================================================
// CONFIGURATION
// =========================================================

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
const SUPABASE_SECRET_KEY =   process.env.SUPABASE_SECRET_KEY;
const SIGNALWIRE_SPACE_NAME =
    process.env.SIGNALWIRE_SPACE_NAME;

const SIGNALWIRE_PROJECT_ID =
    process.env.SIGNALWIRE_PROJECT_ID;

const SIGNALWIRE_API_TOKEN =
    process.env.SIGNALWIRE_API_TOKEN;

const SIGNALWIRE_PHONE_NUMBER =
    process.env.SIGNALWIRE_PHONE_NUMBER;

if (!SUPABASE_URL) {
    console.warn("WARNING: SUPABASE_URL is missing from .env");
}

if (!SUPABASE_PUBLISHABLE_KEY) {
    console.warn("WARNING: SUPABASE_PUBLISHABLE_KEY is missing from .env");
}


// =========================================================
// MIDDLEWARE
// =========================================================

app.use(cors());

// =========================================================
// JSON BODY PARSER
// SAFEPAY WEBHOOK MUST KEEP RAW BODY FOR HMAC VERIFICATION
// =========================================================

app.use((req, res, next) => {

    const requestPath =
        String(req.path || "").split("?")[0];

    if (requestPath === "/webhook/safepay") {

        return express.raw({
            type: "application/json"
        })(req, res, next);

    }

    return express.json()(req, res, next);

});

app.use(express.urlencoded({ extended: true }));

// Serve frontend
app.use(express.static(path.join(__dirname, "public")));

// =========================================================
// HELPER: GET BEARER TOKEN
// =========================================================

function getBearerToken(req) {
    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
        return null;
    }

    return authorization.substring(7).trim();
}

// =========================================================
// HELPER: AUTHENTICATE SUPABASE USER
// =========================================================

async function authenticateRequest(req) {
    try {
        const token = getBearerToken(req);

        if (!token) {
            return {
                success: false,
                status: 401,
                error: "Missing authentication token."
            };
        }

        if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
            return {
                success: false,
                status: 500,
                error: "Supabase configuration is missing on the server."
            };
        }

        const response = await fetch(
            `${SUPABASE_URL}/auth/v1/user`,
            {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${token}`,
                    apikey: SUPABASE_PUBLISHABLE_KEY
                }
            }
        );

        const data = await response.json();

        if (!response.ok || !data || !data.id) {
            return {
                success: false,
                status: 401,
                error: "Your login session is invalid or expired."
            };
        }

        return {
            success: true,
            user: data,
            token
        };
    } catch (error) {
        console.error("Supabase authentication error:", error);

        return {
            success: false,
            status: 500,
            error: "Unable to verify your login session."
        };
    }
}

// =========================================================
// HELPER: GET CUSTOMER PROFILE
// =========================================================

async function getProfile(token, userId) {
    try {
        if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
            throw new Error("Supabase configuration is missing.");
        }

        const url =
            `${SUPABASE_URL}/rest/v1/profiles` +
            `?id=eq.${encodeURIComponent(userId)}` +
            `&select=*`;

        const response = await fetch(url, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                apikey: SUPABASE_PUBLISHABLE_KEY
            }
        });

        const data = await response.json();

        if (!response.ok) {
            console.error("Supabase profile error:", data);

            throw new Error(
                data.message ||
                data.error_description ||
                "Unable to load customer profile."
            );
        }

        if (!Array.isArray(data) || data.length === 0) {
            return null;
        }

        return data[0];
    } catch (error) {
        console.error("getProfile error:", error);
        throw error;
    }
}
// =========================================================
// HELPER: GET USER ORGANIZATION
// =========================================================
//
// This is the central organization lookup for Dialeaze.
// It determines which organization the authenticated user
// belongs to and what role they have.
//
// IMPORTANT:
// This does NOT modify any existing calling, messaging,
// voicemail, recording, contacts, or billing data.
// =========================================================

async function getUserOrganization(userId) {
    try {
        if (
            !SUPABASE_URL ||
            !SUPABASE_SECRET_KEY
        ) {
            throw new Error(
                "Supabase server configuration is missing."
            );
        }

        // Find the user's active organization membership.
        const membershipResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/organization_members` +
                `?user_id=eq.${encodeURIComponent(userId)}` +
                `&status=eq.pending` +
                `&select=id,organization_id,user_id,email,role,status,joined_at` +
                `&order=created_at.asc` +
                `&limit=1`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        Accept:
                            "application/json"
                    }
                }
            );

        const membershipData =
            await membershipResponse.json();

        if (!membershipResponse.ok) {
            console.error(
                "Organization membership lookup error:",
                membershipData
            );

            throw new Error(
                membershipData?.message ||
                "Unable to load organization membership."
            );
        }

        if (
            !Array.isArray(membershipData) ||
            membershipData.length === 0
        ) {
            return null;
        }

        const membership =
            membershipData[0];

        // Load the organization itself.
        const organizationResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/organizations` +
                `?id=eq.${encodeURIComponent(
                    membership.organization_id
                )}` +
                `&select=id,name,owner_user_id,plan,status,created_at,updated_at` +
                `&limit=1`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        Accept:
                            "application/json"
                    }
                }
            );

        const organizationData =
            await organizationResponse.json();

        if (!organizationResponse.ok) {
            console.error(
                "Organization lookup error:",
                organizationData
            );

            throw new Error(
                organizationData?.message ||
                "Unable to load organization."
            );
        }

        if (
            !Array.isArray(organizationData) ||
            organizationData.length === 0
        ) {
            return null;
        }

        const organization =
            organizationData[0];

        return {
            id:
                organization.id,

            name:
                organization.name,

            ownerUserId:
                organization.owner_user_id,

            plan:
                organization.plan,

            status:
                organization.status,

            role:
                membership.role,

            memberStatus:
                membership.status,

            membershipId:
                membership.id,

            joinedAt:
                membership.joined_at || null
        };

    } catch (error) {
        console.error(
            "getUserOrganization error:",
            error
        );

        throw error;
    }
}

// =========================================================
// DIALEAZE ORGANIZATION PERMISSIONS
// =========================================================
//
// These helpers provide the authorization foundation for
// multi-user Dialeaze organizations.
//
// ROLE HIERARCHY:
//
// owner  â†’ full organization control
// admin  â†’ team + number management
// member â†’ own Dialeaze communications
//
// IMPORTANT:
// These helpers do not change any existing communication
// routes yet. They will be used by future organization
// endpoints such as Team Members and Number Assignment.
// =========================================================
// =========================================================
// DIALEAZE SUBSCRIPTION HELPERS
// =========================================================

async function getUserSubscription(userId) {
    try {
        if (!userId) {
            return null;
        }

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/subscriptions` +
            `?user_id=eq.${encodeURIComponent(userId)}` +
            `&status=in.(pending,active,past_due,paused)` +
            `&order=created_at.desc` +
            `&limit=1`,
            {
                method: "GET",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey:
                        SUPABASE_SECRET_KEY,
                    Accept:
                        "application/json"
                }
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "Subscription lookup error:",
                data
            );

            return null;
        }

        if (
            !Array.isArray(data) ||
            data.length === 0
        ) {
            return null;
        }

        return data[0];

    } catch (error) {
        console.error(
            "getUserSubscription error:",
            error
        );

        return null;
    }
}


// =========================================================
// CHECK WHETHER SUBSCRIPTION IS ACTIVE
// =========================================================

function subscriptionAllowsService(subscription) {
    if (!subscription) {
        return false;
    }

    const status =
        String(
            subscription.status || ""
        ).toLowerCase();

    return (
        status === "active" ||
        status === "past_due"
    );
}


// =========================================================
// CHECK BUSINESS PLAN
// =========================================================

function subscriptionIsBusiness(subscription) {
    if (!subscription) {
        return false;
    }

    return (
        String(
            subscription.plan || ""
        ).toLowerCase() === "business"
    );
}

async function requireOrganizationMember(req) {
    const auth =
        await authenticateRequest(req);

    if (!auth.success) {
        return {
            success: false,
            status: auth.status,
            error: auth.error
        };
    }

    const organization =
        await getUserOrganization(
            auth.user.id
        );

    if (!organization) {
        return {
            success: false,
            status: 403,
            error:
                "Your Dialeaze account is not connected to an active organization."
        };
    }

    if (
        organization.status !== "active"
    ) {
        return {
            success: false,
            status: 403,
            error:
                "Your Dialeaze organization is not active."
        };
    }

    if (
        organization.memberStatus !== "active"
    ) {
        return {
            success: false,
            status: 403,
            error:
                "Your organization membership is not active."
        };
    }

    return {
        success: true,
        user: auth.user,
        organization
    };
}


async function requireOrganizationAdmin(req) {
    const result =
        await requireOrganizationMember(
            req
        );

    if (!result.success) {
        return result;
    }

    const role =
        String(
            result.organization.role || ""
        ).toLowerCase();

    if (
        role !== "owner" &&
        role !== "admin"
    ) {
        return {
            success: false,
            status: 403,
            error:
                "Owner or Admin permission is required."
        };
    }

    return result;
}

// =========================================================
// DIALEAZE LIVE MONITORING
// BUSINESS OWNER / ADMIN ONLY
// =========================================================
//
// This is intentionally kept separate from the normal
// Dialer call-control system.
//
// It tracks currently active calls for the authenticated
// organization and provides supervisor-only call control.
//
// The map is ephemeral by design: Live Monitoring is a
// real-time view, while Supabase remains the permanent
// source of truth for normal call history.
// =========================================================

const liveMonitoringCalls = new Map();

const LIVE_MONITORING_ACTIVE_STATES = new Set([
    "created",
    "trying",
    "ringing",
    "answered",
    "connected",
    "on_hold",
    "held"
]);

const LIVE_MONITORING_TERMINAL_STATES = new Set([
    "ended",
    "failed",
    "busy",
    "declined",
    "rejected",
    "cancelled",
    "canceled",
    "no_answer",
    "noanswer",
    "timeout"
]);

function normalizeLiveMonitoringState(state) {

    const value =
        String(state || "")
            .trim()
            .toLowerCase();

    if (
        value === "answered" ||
        value === "connected"
    ) {
        return "connected";
    }

    if (
        value === "on_hold" ||
        value === "held" ||
        value === "hold"
    ) {
        return "on_hold";
    }

    if (
        value === "ringing" ||
        value === "trying" ||
        value === "created"
    ) {
        return "ringing";
    }

    if (
        LIVE_MONITORING_TERMINAL_STATES.has(value)
    ) {
        return "ended";
    }

    return value || "ringing";
}


function isLiveMonitoringActive(state) {

    const normalized =
        normalizeLiveMonitoringState(state);

    return (
        normalized === "ringing" ||
        normalized === "connected" ||
        normalized === "on_hold"
    );
}


async function requireLiveMonitoringAccess(req) {

    const access =
        await requireOrganizationAdmin(req);

    if (!access.success) {
        return access;
    }

    const organization =
        access.organization;

    const plan =
        String(
            organization.plan || ""
        ).toLowerCase();

    if (plan !== "business") {

        return {
            success: false,
            status: 403,
            error:
                "Live Monitoring is available only on the Business plan."
        };

    }

    return {
        ...access,
        success: true
    };
}


async function getOrganizationMembersForMonitoring(
    organizationId
) {

    const response =
        await fetch(
            `${SUPABASE_URL}/rest/v1/organization_members` +
            `?organization_id=eq.${encodeURIComponent(
                organizationId
            )}` +
            `&status=eq.active` +
            `&select=user_id,email,role`,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );

    const data =
        await response.json();

    if (!response.ok) {

        console.error(
            "Live Monitoring members lookup failed:",
            data
        );

        throw new Error(
            "Unable to load organization members."
        );

    }

    return Array.isArray(data)
        ? data
        : [];
}


async function getMonitoringProfiles(
    userIds
) {

    if (
        !Array.isArray(userIds) ||
        userIds.length === 0
    ) {
        return new Map();
    }

    const encodedIds =
        userIds
            .map(
                id =>
                    `"${String(id).replace(
                        /"/g,
                        '\\"'
                    )}"`
            )
            .join(",");

    const response =
        await fetch(
            `${SUPABASE_URL}/rest/v1/profiles` +
            `?id=in.(${encodedIds})` +
            `&select=id,full_name,email`,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );

    const data =
        await response.json();

    if (!response.ok) {

        console.error(
            "Live Monitoring profile lookup failed:",
            data
        );

        return new Map();
    }

    const profileMap =
        new Map();

    if (Array.isArray(data)) {

        data.forEach(profile => {

            profileMap.set(
                profile.id,
                profile
            );

        });

    }

    return profileMap;
}


// =========================================================
// LIVE MONITORING — ACTIVE CALLS
// =========================================================

app.get(
    "/api/live-monitoring/calls",
    async (req, res) => {

        try {

            const access =
                await requireLiveMonitoringAccess(
                    req
                );

            if (!access.success) {

                return res
                    .status(access.status)
                    .json({
                        success: false,
                        error:
                            access.error
                    });

            }

            const organizationId =
                access.organization.id;

            const members =
                await getOrganizationMembersForMonitoring(
                    organizationId
                );

            const memberMap =
                new Map();

            members.forEach(member => {

                memberMap.set(
                    member.user_id,
                    member
                );

            });

            const profileMap =
                await getMonitoringProfiles(
                    members.map(
                        member =>
                            member.user_id
                    )
                );

            const calls = [];

            liveMonitoringCalls.forEach(
                call => {

                    const member =
                        memberMap.get(
                            call.userId
                        );

                    if (!member) {
                        return;
                    }

                    const state =
                        normalizeLiveMonitoringState(
                            call.state
                        );

                    if (
                        !isLiveMonitoringActive(
                            state
                        )
                    ) {
                        return;
                    }

                    const profile =
                        profileMap.get(
                            call.userId
                        );

                    const agentName =
                        profile?.full_name ||
                        member.email ||
                        "Team Member";

                    calls.push({

                        callId:
                            call.callId,

                        parentCallId:
                            call.parentCallId ||
                            null,

                        childCallId:
                            call.childCallId ||
                            null,

                        usageId:
                            call.usageId ||
                            null,

                        userId:
                            call.userId,

                        agentName,

                        agentEmail:
                            profile?.email ||
                            member.email ||
                            "",

                        direction:
                            call.direction ||
                            "outbound",

                        customerNumber:
                            call.customerNumber ||
                            "Unknown",

                        dialeazeNumber:
                            call.dialeazeNumber ||
                            null,

                        status:
                            state,

                        startedAt:
                            call.startedAt ||
                            call.createdAt ||
                            new Date().toISOString(),

                        answeredAt:
                            call.answeredAt ||
                            null,

                        createdAt:
                            call.createdAt ||
                            null

                    });

                }
            );

            calls.sort(
                (a, b) =>
                    new Date(
                        a.startedAt
                    ) -
                    new Date(
                        b.startedAt
                    )
            );

            return res.json({

                success: true,

                calls,

                count:
                    calls.length

            });

        } catch (error) {

            console.error(
                "Live Monitoring calls error:",
                error
            );

            return res.status(500).json({

                success: false,

                error:
                    "Unable to load active calls."

            });

        }

    }
);


// =========================================================
// LIVE MONITORING — TODAY'S STATS
// =========================================================

app.get(
    "/api/live-monitoring/stats",
    async (req, res) => {

        try {

            const access =
                await requireLiveMonitoringAccess(
                    req
                );

            if (!access.success) {

                return res
                    .status(access.status)
                    .json({
                        success: false,
                        error:
                            access.error
                    });

            }

            const organizationId =
                access.organization.id;

            const members =
                await getOrganizationMembersForMonitoring(
                    organizationId
                );

            const userIds =
                members.map(
                    member =>
                        member.user_id
                );

            let todayTotal =
                0;

            if (userIds.length > 0) {

                const encodedIds =
                    userIds
                        .map(
                            id =>
                                `"${String(id).replace(
                                    /"/g,
                                    '\\"'
                                )}"`
                        )
                        .join(",");

                const today =
                    new Date();

                today.setUTCHours(
                    0,
                    0,
                    0,
                    0
                );

                const response =
                    await fetch(
                        `${SUPABASE_URL}/rest/v1/customer_call_usage` +
                        `?user_id=in.(${encodedIds})` +
                        `&created_at=gte.${encodeURIComponent(
                            today.toISOString()
                        )}` +
                        `&select=id`,
                        {
                            method: "GET",

                            headers: {
                                Authorization:
                                    `Bearer ${SUPABASE_SECRET_KEY}`,

                                apikey:
                                    SUPABASE_SECRET_KEY,

                                Accept:
                                    "application/json",

                                Prefer:
                                    "count=exact"
                            }
                        }
                    );

                if (response.ok) {

                    const contentRange =
                        response.headers.get(
                            "content-range"
                        );

                    if (contentRange) {

                        const match =
                            contentRange.match(
                                /\/(\d+)$/
                            );

                        if (match) {
                            todayTotal =
                                Number(
                                    match[1]
                                ) || 0;
                        }

                    } else {

                        const rows =
                            await response.json();

                        todayTotal =
                            Array.isArray(rows)
                                ? rows.length
                                : 0;

                    }

                }

            }

            const activeCalls =
                Array.from(
                    liveMonitoringCalls.values()
                ).filter(
                    call =>
                        isLiveMonitoringActive(
                            call.state
                        )
                );

            const connectedCalls =
                activeCalls.filter(
                    call =>
                        normalizeLiveMonitoringState(
                            call.state
                        ) === "connected"
                );

            const ringingCalls =
                activeCalls.filter(
                    call =>
                        normalizeLiveMonitoringState(
                            call.state
                        ) === "ringing"
                );

            const onHoldCalls =
                activeCalls.filter(
                    call =>
                        normalizeLiveMonitoringState(
                            call.state
                        ) === "on_hold"
                );

            return res.json({

                success: true,

                stats: {

                    activeCalls:
                        activeCalls.length,

                    connectedCalls:
                        connectedCalls.length,

                    ringingCalls:
                        ringingCalls.length,

                    onHoldCalls:
                        onHoldCalls.length,

                    todayTotalCalls:
                        todayTotal

                }

            });

        } catch (error) {

            console.error(
                "Live Monitoring stats error:",
                error
            );

            return res.status(500).json({

                success: false,

                error:
                    "Unable to load monitoring statistics."

            });

        }

    }
);


// =========================================================
// LIVE MONITORING — END ACTIVE CALL
// =========================================================

app.post(
    "/api/live-monitoring/end",
    async (req, res) => {

        try {

            const access =
                await requireLiveMonitoringAccess(
                    req
                );

            if (!access.success) {

                return res
                    .status(access.status)
                    .json({
                        success: false,
                        error:
                            access.error
                    });

            }

            const {
                callId
            } = req.body || {};

            if (!callId) {

                return res.status(400).json({

                    success: false,

                    error:
                        "callId is required."

                });

            }

            const monitoredCall =
                liveMonitoringCalls.get(
                    callId
                );

            if (!monitoredCall) {

                return res.status(404).json({

                    success: false,

                    error:
                        "The call is no longer active."

                });

            }

            /*
             * Make absolutely sure this call belongs
             * to the supervisor's organization.
             */
            const memberResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members` +
                    `?organization_id=eq.${encodeURIComponent(
                        access.organization.id
                    )}` +
                    `&user_id=eq.${encodeURIComponent(
                        monitoredCall.userId
                    )}` +
                    `&status=eq.active` +
                    `&select=user_id` +
                    `&limit=1`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );

            const memberData =
                await memberResponse.json();

            if (
                !memberResponse.ok ||
                !Array.isArray(memberData) ||
                memberData.length === 0
            ) {

                return res.status(403).json({

                    success: false,

                    error:
                        "You are not authorized to control this call."

                });

            }

            /*
             * Prefer the PSTN child call because that is
             * the actual customer leg of Dialeaze outbound
             * calls.
             */
            const signalWireCallId =
                monitoredCall.childCallId ||
                monitoredCall.callId ||
                monitoredCall.parentCallId;

            if (!signalWireCallId) {

                return res.status(400).json({

                    success: false,

                    error:
                        "No SignalWire call ID is available."

                });

            }

            const basicAuth =
                Buffer
                    .from(
                        `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
                    )
                    .toString("base64");

            const response =
                await fetch(
                    `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/calling/calls`,
                    {
                        method: "POST",

                        headers: {

                            Authorization:
                                `Basic ${basicAuth}`,

                            "Content-Type":
                                "application/json",

                            Accept:
                                "application/json"

                        },

                        body:
                            JSON.stringify({

                                command:
                                    "calling.end",

                                id:
                                    signalWireCallId,

                                params: {

                                    reason:
                                        "hangup"

                                }

                            })

                    }
                );

            const responseText =
                await response.text();

            let responseData =
                null;

            try {

                responseData =
                    responseText
                        ? JSON.parse(
                            responseText
                        )
                        : null;

            } catch {

                responseData =
                    responseText;

            }

            if (!response.ok) {

                console.error(
                    "Live Monitoring SignalWire end error:",
                    response.status,
                    responseData
                );

                return res.status(502).json({

                    success: false,

                    error:
                        "SignalWire could not end the call."

                });

            }

            console.log(
                "🔴 LIVE MONITORING ENDED CALL:",
                {
                    supervisor:
                        access.user.id,

                    organization:
                        access.organization.id,

                    callId,

                    signalWireCallId

                }
            );

            liveMonitoringCalls.delete(
                callId
            );

            if (
                monitoredCall.childCallId
            ) {

                liveMonitoringCalls.delete(
                    monitoredCall.childCallId
                );

            }

            if (
                monitoredCall.parentCallId
            ) {

                liveMonitoringCalls.delete(
                    monitoredCall.parentCallId
                );

            }

            return res.json({

                success: true,

                message:
                    "The call has been terminated."

            });

        } catch (error) {

            console.error(
                "Live Monitoring end-call error:",
                error
            );

            return res.status(500).json({

                success: false,

                error:
                    "Unable to terminate the call."

            });

        }

    }
);

async function requireOrganizationOwner(req) {
    const result =
        await requireOrganizationMember(
            req
        );

    if (!result.success) {
        return result;
    }

    const role =
        String(
            result.organization.role || ""
        ).toLowerCase();

    if (role !== "owner") {
        return {
            success: false,
            status: 403,
            error:
                "Owner permission is required."
        };
    }

    return result;
}

// =========================================================
// DIALEAZE PLATFORM OWNER
// =========================================================
//
// Platform Owner is different from an organization owner.
//
// Organization owners can manage their own company.
// Platform Owner can manage ALL Dialeaze organizations.
//
// The authorized user ID is stored only in Render
// environment variables and is never exposed to the frontend.
// =========================================================

async function requirePlatformOwner(req) {

    const auth =
        await authenticateRequest(req);

    if (!auth.success) {

        return {
            success: false,
            status: auth.status,
            error: auth.error
        };

    }


    const platformOwnerId =
        String(
            process.env.DIALEAZE_PLATFORM_OWNER_USER_ID ||
            ""
        ).trim();


    if (!platformOwnerId) {

        console.error(
            "DIALEAZE_PLATFORM_OWNER_USER_ID is not configured."
        );

        return {
            success: false,
            status: 500,
            error:
                "Platform owner configuration is missing."
        };

    }


    if (
        String(auth.user.id) !==
        platformOwnerId
    ) {

        return {
            success: false,
            status: 403,
            error:
                "Platform Owner permission is required."
        };

    }


    return {
        success: true,
        user: auth.user
    };

}


// =========================================================
// DIALEAZE PLAN FEATURE PERMISSIONS
// $41 SOLO vs $100 BUSINESS
// =========================================================

const DIALEAZE_PLAN_FEATURES = {
  solo: {
    dialer: true,
    messaging: true,
    contacts: true,
    call_history: true,
    recordings: true,
    billing: true,
    settings: true,

    team: false,
    shared_inbox: false,
    live_monitoring: false,
    crm_integrations: false,
    advanced_routing: false
  },

  business: {
    dialer: true,
    messaging: true,
    contacts: true,
    call_history: true,
    recordings: true,
    billing: true,
    settings: true,

    team: true,
    shared_inbox: true,
    live_monitoring: true,
    crm_integrations: true,
    advanced_routing: true
  }
};

function getPlanFeatures(subscription) {
  const rawPlan = String(
    subscription?.plan || "solo"
  )
    .trim()
    .toLowerCase();

  /*
   * Dialeaze currently has two plans:
   *
   * solo     = $41/month
   * business = $100/month
   *
   * "pro" is a legacy value from the old system.
   * During the migration, Pro is treated as Business
   * so existing Business customers do not lose access.
   */
  const plan =
    rawPlan === "business" || rawPlan === "pro"
      ? "business"
      : "solo";

  return DIALEAZE_PLAN_FEATURES[plan] ||
    DIALEAZE_PLAN_FEATURES.solo;
}

function planHasFeature(subscription, feature) {
  const features = getPlanFeatures(subscription);
  return features[feature] === true;
}

function requirePlanFeature(feature) {
  return async (req, res, next) => {
    try {
      const auth = await authenticateRequest(req);

req.dialeazeUser = auth.user;

const subscription = await getUserSubscription(auth.user.id);

      if (!subscriptionAllowsService(subscription)) {
        return res.status(403).json({
          error: "Active subscription required."
        });
      }

      if (!planHasFeature(subscription, feature)) {
        return res.status(403).json({
          error: "This feature is available on the Business plan.",
          feature,
          plan: subscription?.plan || "solo",
          required_plan: "business"
        });
      }

      req.dialeazeSubscription = subscription;
      req.dialeazePlanFeatures = getPlanFeatures(subscription);

      next();
    } catch (error) {
      console.error(
        `Plan feature check failed for ${feature}:`,
        error
      );

      return res.status(401).json({
        error: "Authentication required."
      });
    }
  };
}


// =========================================================
// SIGNALWIRE SUBSCRIBER ACCESS TOKEN
// =========================================================

app.post("/api/signalwire-token", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        if (
            !SIGNALWIRE_SPACE_NAME ||
            !SIGNALWIRE_PROJECT_ID ||
            !SIGNALWIRE_API_TOKEN
        ) {
            return res.status(500).json({
                success: false,
                error: "SignalWire configuration is missing on the server."
            });
        }

        const user = auth.user;

        // ---------------------------------------------------------
        // LOAD Dialeaze PROFILE
        // ---------------------------------------------------------

        const profile = await getProfile(
            auth.token,
            user.id
        );

        if (
            !profile ||
            profile.signalwire_provisioned !== true ||
            !profile.signalwire_subscriber_id
        ) {
            return res.status(403).json({
                success: false,
                error:
                    "Your Dialeaze account is not provisioned for calling yet."
            });
        }

        const expectedSubscriberId =
    profile.signalwire_subscriber_id;

// The SignalWire Subscriber reference must come from
// the already-existing verified Resource.
// Do not assume it is the customer's Dialeaze login email.
let reference = null;

        const basicAuth = Buffer.from(
            `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
        ).toString("base64");

     // ---------------------------------------------------------
// SAFETY CHECK #1
//
// FIND THE EXACT EXISTING SIGNALWIRE SUBSCRIBER.
//
// READ ONLY.
// NO SUBSCRIBER CREATION.
// NO PHONE PURCHASE.
// NO CALL.
// NO TOKEN REQUEST YET.
// ---------------------------------------------------------

let nextUrl =
    `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/fabric/resources/subscribers`;

let existingSubscriber = null;

while (nextUrl) {

    const listResponse =
        await fetch(
            nextUrl,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Basic ${basicAuth}`,

                    Accept:
                        "application/json"
                }
            }
        );

    const listText =
        await listResponse.text();

    let listData = null;

    try {

        listData =
            listText
                ? JSON.parse(listText)
                : null;

    } catch (parseError) {

        console.error(
            "SignalWire Subscriber list returned non-JSON:",
            listResponse.status,
            listText
        );

        return res.status(502).json({
            success: false,
            error:
                "SignalWire Subscriber verification failed. No token was requested."
        });

    }


    if (!listResponse.ok) {

        console.error(
            "SignalWire Subscriber list failed:",
            listResponse.status,
            listData
        );

        return res.status(502).json({
            success: false,
            error:
                "Unable to verify the existing SignalWire Subscriber. No token was requested."
        });

    }


    const subscribers =
        Array.isArray(listData?.data)
            ? listData.data
            : [];


    console.log(
        "SignalWire Subscriber verification:",
        {
            status:
                listResponse.status,

            subscriberCount:
                subscribers.length,

            expectedSubscriberId,

            subscribers:
                subscribers.map(
                    (subscriber) => ({
                        resourceId:
                            subscriber?.id || null,

                        subscriberId:
                            subscriber?.subscriber?.id ||
                            subscriber?.subscriber_id ||
                            null,

                        email:
                            subscriber?.email ||
                            subscriber?.subscriber?.email ||
                            null
                    })
                )
        }
    );


    existingSubscriber =
        subscribers.find(
            (subscriber) => {

                const resourceId =
                    subscriber?.id ||
                    null;

                const subscriberId =
                    subscriber?.subscriber?.id ||
                    subscriber?.subscriber_id ||
                    null;


                return (
                    resourceId ===
                        expectedSubscriberId ||

                    subscriberId ===
                        expectedSubscriberId
                );

            }
        );


    if (existingSubscriber) {
        break;
    }


    // SignalWire pagination
    nextUrl =
        listData?.links?.next ||
        null;

}


// ---------------------------------------------------------
// HARD STOP
//
// If the exact existing Subscriber was not found,
// DO NOT request a token.
// ---------------------------------------------------------

if (!existingSubscriber) {

    console.error(
        "SIGNALWIRE SAFETY STOP: Exact existing Subscriber not found:",
        {
            expectedSubscriberId
        }
    );

    return res.status(409).json({
        success: false,
        error:
            "Your existing SignalWire Subscriber could not be verified. No token was requested and no new Subscriber was created."
    });

}


// ---------------------------------------------------------
// GET THE VERIFIED SUBSCRIBER REFERENCE
// ---------------------------------------------------------

reference =
    existingSubscriber?.subscriber?.email ||
    existingSubscriber?.email ||
    null;


if (!reference) {

    console.error(
        "SIGNALWIRE SAFETY STOP: Existing Subscriber has no reference:",
        {
            expectedSubscriberId
        }
    );

    return res.status(409).json({
        success: false,
        error:
            "The existing SignalWire Subscriber has no valid reference. No token was requested."
    });

}


console.log(
    "SignalWire EXISTING Subscriber verified:",
    {
        expectedSubscriberId,

        resourceId:
            existingSubscriber?.id ||
            null,

        subscriberId:
            existingSubscriber?.subscriber?.id ||
            existingSubscriber?.subscriber_id ||
            null,

        reference
    }
);
        // ---------------------------------------------------------
        // SAFETY CHECK #2
        //
        // ONLY AFTER THE EXACT EXISTING SUBSCRIBER IS VERIFIED
        // DO WE REQUEST THE SAT.
        // ---------------------------------------------------------

        const tokenResponse = await fetch(
            `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/fabric/subscribers/tokens`,
            {
                method: "POST",
                headers: {
                    Authorization: `Basic ${basicAuth}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
    reference
})
            }
        );

        const tokenText = await tokenResponse.text();

        let tokenData = null;

        try {
            tokenData = tokenText
                ? JSON.parse(tokenText)
                : null;
        } catch (parseError) {
            console.error(
                "SignalWire token endpoint returned non-JSON:",
                tokenResponse.status,
                tokenText
            );

            return res.status(502).json({
                success: false,
                error:
                    "SignalWire returned an invalid token response."
            });
        }

        if (!tokenResponse.ok) {
            console.error(
                "SignalWire SAT creation failed:",
                tokenResponse.status,
                tokenData
            );

            return res.status(502).json({
                success: false,
                error:
                    tokenData?.message ||
                    tokenData?.error ||
                    tokenData?.errors?.[0]?.message ||
                    "Unable to create SignalWire access token."
            });
        }

        // ---------------------------------------------------------
        // SAFETY CHECK #3
        //
        // SignalWire MUST return the SAME Subscriber ID.
        // ---------------------------------------------------------

       const verifiedResourceId =
    existingSubscriber?.id ||
    null;

const verifiedSubscriberId =
    existingSubscriber?.subscriber?.id ||
    existingSubscriber?.subscriber_id ||
    null;

const returnedSubscriberId =
    tokenData?.subscriber_id ||
    null;


if (
    !returnedSubscriberId ||
    (
        returnedSubscriberId !==
            expectedSubscriberId &&

        returnedSubscriberId !==
            verifiedResourceId &&

        returnedSubscriberId !==
            verifiedSubscriberId
    )
) {

    console.error(
        "SIGNALWIRE SAFETY STOP: Wrong Subscriber returned:",
        {
            expectedSubscriberId,

            verifiedResourceId,

            verifiedSubscriberId,

            returnedSubscriberId
        }
    );

    return res.status(409).json({
        success: false,
        error:
            "SignalWire returned a different Subscriber identity. The token was rejected."
    });

}

        console.log(
            "SignalWire SAT issued for verified Subscriber:",
            expectedSubscriberId
        );

                const tokenParts =
            String(tokenData.token || "")
                .split(".");

        let tokenExpiresAt =
            Date.now() +
            (2 * 60 * 60 * 1000);

        if (tokenParts.length === 3) {
            try {
                const payload =
                    JSON.parse(
                        Buffer.from(
                            tokenParts[1],
                            "base64url"
                        ).toString("utf8")
                    );

                if (
                    Number.isFinite(
                        Number(payload.exp)
                    )
                ) {
                    tokenExpiresAt =
                        Number(payload.exp) * 1000;
                }
            } catch (decodeError) {
                console.warn(
                    "Could not decode SignalWire SAT expiry; using default expiry.",
                    decodeError
                );
            }
        }

        console.log(
            "SignalWire SAT expiry:",
            new Date(tokenExpiresAt).toISOString()
        );

        return res.json({
            success: true,
            token:
                tokenData.token,
            expiresAt:
                tokenExpiresAt,
            subscriberId:
                tokenData.subscriber_id
        });

    } catch (error) {
        console.error(
            "SignalWire token endpoint error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to create SignalWire access token."
        });
    }
});

// =========================================================
// HEALTH CHECK
// =========================================================

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        message: "Dialeaze Dialer server is running.",
        time: new Date().toISOString()
    });
});


// =========================================================
// ACCOUNT
// =========================================================

app.get("/api/account", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const user = auth.user;

        const profile = await getProfile(
            auth.token,
            user.id
        );

        if (!profile) {
            return res.status(404).json({
                success: false,
                error: "Customer profile was not found."
            });
        }
// =====================================================
// GET ASSIGNED DIALEAZE PHONE NUMBER
// Used by messaging without changing legacy call data.
// =====================================================

let assignedPhoneNumber = "";

const assignedPhoneResponse =
    await fetch(
        `${SUPABASE_URL}/rest/v1/phone_numbers` +
        `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
        `&status=eq.assigned` +
        `&select=phone_number` +
        `&limit=1`,
        {
            method: "GET",
            headers: {
                Authorization:
                    `Bearer ${SUPABASE_SECRET_KEY}`,
                apikey:
                    SUPABASE_SECRET_KEY,
                Accept:
                    "application/json"
            }
        }
    );

const assignedPhoneData =
    await assignedPhoneResponse.json();

if (
    assignedPhoneResponse.ok &&
    Array.isArray(assignedPhoneData) &&
    assignedPhoneData.length
) {
    assignedPhoneNumber =
        assignedPhoneData[0].phone_number ||
        "";
}
        // IMPORTANT:
        // app.js expects the account information
        // inside data.account

        return res.json({
            success: true,

            account: {
                id: user.id,

                email:
                    profile.email ||
                    user.email ||
                    "",

                displayName:
                    profile.full_name ||
                    "",

                phoneNumber:
                   assignedPhoneNumber ||
    "",


telnyxPhoneNumber:
    "",
                    assignedPhoneNumber:
                 assignedPhoneNumber,
                
                 subscriptionPlan:
    getPlanFeatures({
        plan: profile.subscription_plan
    }).plan,

                subscriptionStatus:
                    profile.subscription_status ||
                    "inactive"
            }
        });
    } catch (error) {
        console.error("Account error:", error);

        return res.status(500).json({
            success: false,
            error: "Unable to load your customer account."
        });
    }
});

// =========================================================
// ORGANIZATION
// =========================================================
//
// Returns the organization and membership information
// for the currently authenticated Dialeaze user.
//
// This is the first organization-aware backend endpoint.
// =========================================================
// =========================================================
// GET CURRENT DIALEAZE SUBSCRIPTION
// =========================================================

app.get(
    "/api/subscription",
    async (req, res) => {
        try {
            const auth =
                await authenticateRequest(req);

            if (!auth.success) {
                return res.status(
                    auth.status
                ).json({
                    success: false,
                    error: auth.error
                });
            }

            const subscription =
                await getUserSubscription(
                    auth.user.id
                );

            if (!subscription) {
                return res.status(404).json({
                    success: false,
                    error:
                        "No active Dialeaze subscription was found."
                });
            }

            return res.json({
                success: true,

                subscription: {
                    id:
                        subscription.id,

                    plan:
                        subscription.plan,

                    status:
                        subscription.status,

                    amountCents:
                        subscription.amount_cents,

                    billingInterval:
                        subscription.billing_interval,

                    currentPeriodStart:
                        subscription.current_period_start,

                    currentPeriodEnd:
                        subscription.current_period_end,

                    nextBillingDate:
                        subscription.next_billing_date,

                    gateway:
                        subscription.gateway,

                    cancelAtPeriodEnd:
                        subscription.cancel_at_period_end,

                    cancelledAt:
                        subscription.cancelled_at,

                    lastPaymentAt:
                        subscription.last_payment_at,

                    lastPaymentStatus:
                        subscription.last_payment_status
                }
            });

        } catch (error) {
            console.error(
                "Subscription GET error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to load your subscription."
            });
        }
    }
);

app.get("/api/organization", async (req, res) => {
    try {
        const auth =
            await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const organization =
            await getUserOrganization(
                auth.user.id
            );

        if (!organization) {
            return res.status(404).json({
                success: false,
                error:
                    "Your Dialeaze account is not connected to an organization yet."
            });
        }

        return res.json({
            success: true,
            organization
        });

    } catch (error) {
        console.error(
            "Organization GET error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to load your Dialeaze organization."
        });
    }
});

// =========================================================
// ORGANIZATION PERMISSION TEST
// =========================================================
//
// Temporary/diagnostic endpoint for verifying that the
// authenticated user's organization role is being resolved
// correctly.
//
// This endpoint is intentionally read-only.
// =========================================================

app.get("/api/organization/access", async (req, res) => {
  try {
    const auth = await authenticateRequest(req);

    if (!auth.success) {
      return res.status(auth.status).json({
        success: false,
        error: auth.error
      });
    }

    const organization = await getUserOrganization(auth.user.id);
    const subscription = await getUserSubscription(auth.user.id);

    const plan = String(
      subscription?.plan ||
      organization?.plan ||
      "solo"
    ).toLowerCase();

    const features = getPlanFeatures({
      ...(subscription || {}),
      plan
    });

    const isBusiness = plan === "business";

    const role = organization?.role || "member";

    return res.json({
      organization: organization
        ? {
            id: organization.id,
            name: organization.name,
            plan,
            status: organization.status,
            role,
            memberStatus: organization.memberStatus
          }
        : null,

      subscription: subscription
        ? {
            plan: subscription.plan,
            status: subscription.status
          }
        : null,

      permissions: {
        // Core features
        canUseDialer: features.dialer,
        canManageOwnAccount: true,

        // Organization features
        canManageTeam:
          isBusiness &&
          (role === "owner" || role === "admin"),

        canManageNumbers:
          isBusiness &&
          (role === "owner" || role === "admin"),

        canViewTeamActivity:
          isBusiness &&
          (role === "owner" || role === "admin"),

        canManageBilling:
          role === "owner",

        canManageOrganization:
          role === "owner",

        // Business-only features
        canUseSharedInbox:
          features.shared_inbox,

        canUseLiveMonitoring:
          features.live_monitoring,


        canUseCRMIntegrations:
          features.crm_integrations,

       
      },

      features
    });

  } catch (error) {
    console.error(
      "Organization access error:",
      error
    );

    return res.status(500).json({
      error: "Unable to load organization access."
    });
  }
});

// =========================================================
// ORGANIZATION TEAM MEMBERS
// =========================================================
//
// Returns all members belonging to the authenticated user's
// organization.
//
// OWNER / ADMIN:
//     Can see the complete organization member list.
//
// MEMBER:
//     Can see the organization membership list as well,
//     but future private communication data will still be
//     protected separately.
//
// This endpoint is READ-ONLY.
// =========================================================

app.get(
    "/api/organization/members",
    async (req, res) => {
        try {
            const organizationAccess =
                await requireOrganizationMember(
                    req
                );

            if (!organizationAccess.success) {
                return res.status(
                    organizationAccess.status
                ).json({
                    success: false,
                    error:
                        organizationAccess.error
                });
            }

            const organizationId =
                organizationAccess.organization.id;

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members` +
                    `?organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}` +
                    `&select=id,organization_id,user_id,email,role,status,joined_at,created_at,updated_at` +
                    `&order=created_at.asc`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            Accept:
                                "application/json"
                        }
                    }
                );

            const members =
                await response.json();

            if (!response.ok) {
                console.error(
                    "Organization members lookup error:",
                    members
                );

                return res.status(
                    response.status
                ).json({
                    success: false,
                    error:
                        members?.message ||
                        "Unable to load organization members."
                });
            }

            return res.json({
                success: true,

                organization: {
                    id:
                        organizationAccess
                            .organization.id,

                    name:
                        organizationAccess
                            .organization.name,

                    plan:
                        organizationAccess
                            .organization.plan,

                    status:
                        organizationAccess
                            .organization.status
                },

                currentUser: {
                    userId:
                        organizationAccess
                            .user.id,

                    role:
                        organizationAccess
                            .organization.role,

                    status:
                        organizationAccess
                            .organization.memberStatus
                },

                members:
                    Array.isArray(members)
                        ? members
                        : []
            });

        } catch (error) {
            console.error(
                "Organization members GET error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to load your organization members."
            });
        }
    }
);
// =========================================================
// DIALEAZE BUSINESS — ORGANIZATION SEATS
// =========================================================
//
// Returns the organization's purchased seat entitlement.
//
// BUSINESS PLAN:
//     Owner gets 1 included seat.
//
// ADDITIONAL SEATS:
//     Stored in organization_seats.
//     Only active additional seats count.
//
// IMPORTANT:
//     This endpoint does NOT purchase anything.
//     This endpoint does NOT provision SignalWire.
//     This endpoint does NOT assign phone numbers.
// =========================================================

app.get(
    "/api/organization/seats",
    async (req, res) => {
        try {
            const access =
                await requireOrganizationMember(req);

            if (!access.success) {
                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });
            }

            const subscription =
                await getUserSubscription(
                    access.user.id
                );

            if (
                !subscriptionIsBusiness(
                    subscription
                ) ||
                !subscriptionAllowsService(
                    subscription
                )
            ) {
                return res.status(403).json({
                    success: false,
                    error:
                        "Team seats are available on the Dialeaze Business plan."
                });
            }

            const organizationId =
                access.organization.id;

            // =====================================================
            // LOAD PURCHASED ADDITIONAL SEATS
            // =====================================================

            const seatsResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_seats` +
                    `?organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}` +
                    `&status=eq.active` +
                    `&select=id,organization_id,user_id,seat_type,status,price_cents,payment_reference,purchased_at,created_at` +
                    `&order=created_at.asc`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            Accept:
                                "application/json"
                        }
                    }
                );

            const seatsData =
                await seatsResponse.json();

            if (!seatsResponse.ok) {
                console.error(
                    "Organization seats lookup error:",
                    seatsData
                );

                return res.status(
                    seatsResponse.status
                ).json({
                    success: false,
                    error:
                        seatsData?.message ||
                        "Unable to load organization seats."
                });
            }

            const additionalSeats =
                Array.isArray(seatsData)
                    ? seatsData.length
                    : 0;

            // =====================================================
            // LOAD CURRENT ACTIVE TEAM MEMBERS
            // =====================================================

            const membersResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members` +
                    `?organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}` +
                    `&status=eq.active` +
                    `&select=id,user_id,role,status`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            Accept:
                                "application/json"
                        }
                    }
                );

            const membersData =
                await membersResponse.json();

            if (!membersResponse.ok) {
                console.error(
                    "Organization member seat usage error:",
                    membersData
                );

                return res.status(
                    membersResponse.status
                ).json({
                    success: false,
                    error:
                        membersData?.message ||
                        "Unable to determine seat usage."
                });
            }

            const usedSeats =
                Array.isArray(membersData)
                    ? membersData.length
                    : 0;

            // =====================================================
            // BUSINESS OWNER GETS ONE INCLUDED SEAT
            // =====================================================

            const ownerIncludedSeats = 1;

            const totalSeats =
                ownerIncludedSeats +
                additionalSeats;

            const availableSeats =
                Math.max(
                    totalSeats - usedSeats,
                    0
                );

            return res.json({
                success: true,

                organization: {
                    id:
                        organizationId,

                    name:
                        access.organization.name,

                    plan:
                        "business"
                },

                seats: {
                    ownerIncluded:
                        ownerIncludedSeats,

                    additionalPurchased:
                        additionalSeats,

                    total:
                        totalSeats,

                    used:
                        usedSeats,

                    available:
                        availableSeats
                }
            });

        } catch (error) {
            console.error(
                "Organization seats GET error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to load organization seats."
            });
        }
    }
);
app.get("/api/call-history", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/call_history?user_id=eq.${auth.user.id}&order=created_at.desc`,
            {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${auth.token}`,
                    apikey: SUPABASE_PUBLISHABLE_KEY
                }
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error("Call history fetch error:", data);

            return res.status(response.status).json({
                success: false,
                error:
                    data?.message ||
                    "Unable to load call history."
            });
        }


        return res.json({
            success: true,
            calls: data || []
        });
    } catch (error) {
        console.error("Call history GET error:", error);

        return res.status(500).json({
            success: false,
            error: "Unable to load call history."
        });
    }
});

app.get("/api/phone-numbers", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const areaCode = String(
            req.query.area_code || ""
        ).trim();

        if (areaCode && !/^\d{3}$/.test(areaCode)) {
            return res.status(400).json({
                success: false,
                error: "Area code must be exactly 3 digits."
            });
        }

        /*
         * Get the customer's own reserved/assigned numbers
         * from Supabase.
         *
         * We use the server secret here because this endpoint
         * must be able to see the customer's reserved row.
         */
        const customerNumbersResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/phone_numbers` +
            `?select=id,phone_number,status,reserved_until,signalwire_number_id,purchased_at` +
            `&user_id=eq.${encodeURIComponent(auth.user.id)}` +
            `&status=in.(reserved,assigned)` +
            `&order=created_at.desc`,
            {
                method: "GET",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey:
                        SUPABASE_SECRET_KEY,
                    Accept:
                        "application/json"
                }
            }
        );

        const customerNumbers =
            await customerNumbersResponse.json();

        if (!customerNumbersResponse.ok) {
            console.error(
                "Customer phone numbers fetch error:",
                customerNumbers
            );

            return res.status(
                customerNumbersResponse.status
            ).json({
                success: false,
                error:
                    customerNumbers?.message ||
                    "Unable to load your phone number."
            });
        }

        /*
         * Remove expired reservations from the response.
         * Assigned numbers are always kept.
         */
        const now = Date.now();

        const customerNumberList =
            Array.isArray(customerNumbers)
                ? customerNumbers
                    .filter(number => {
                        if (number.status === "assigned") {
                            return true;
                        }

                        if (
                            number.status === "reserved" &&
                            number.reserved_until
                        ) {
                            return (
                                new Date(
                                    number.reserved_until
                                ).getTime() > now
                            );
                        }

                        return false;
                    })
                    .map(number => ({
                        phone_number:
                            number.phone_number,
                        status:
                            number.status,
                        reserved_until:
                            number.reserved_until || null,
                        signalwire_number_id:
                            number.signalwire_number_id ||
                            null,
                        purchased_at:
                            number.purchased_at ||
                            null
                    }))
                    .filter(
                        number =>
                            number.phone_number
                    )
                : [];

        /*
         * Get currently available numbers from SignalWire.
         */
        const signalWireAuth =
            Buffer.from(
                `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
            ).toString("base64");

       const response = await fetch(
  `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/laml/2010-04-01/Accounts/${SIGNALWIRE_PROJECT_ID}/AvailablePhoneNumbers/US/Local?AreaCode=${areaCode}`,
  {
    method: "GET",
    headers: {
      Authorization: `Basic ${signalWireAuth}`,
      Accept: "application/json"
    }
  }
);

        const data =
            await response.json();

            console.log("========================================");
console.log("DIALEAZE SIGNALWIRE NUMBER SEARCH");
console.log("Area Code:", areaCode);
console.log("SignalWire HTTP Status:", response.status);
console.log("SignalWire Response:", JSON.stringify(data, null, 2));
console.log("========================================");

        if (!response.ok) {
            console.error(
                "Phone numbers fetch error:",
                data
            );

            return res.status(
                response.status
            ).json({
                success: false,
                error:
                    data?.message ||
                    "Unable to load phone numbers."
            });
        }

       const signalWireNumbers = Array.isArray(data?.available_phone_numbers)
  ? data.available_phone_numbers
  : [];

        const availableNumbers =
            signalWireNumbers
                .map(number => ({
                    phone_number:
                        number.phone_number ||
                        number.number ||
                        number.e164,
                    status:
                        "available"
                }))
                .filter(
                    number =>
                        number.phone_number
                );

        /*
         * Prevent the customer's reserved/assigned number
         * from appearing again as an available number.
         */
        const customerPhoneSet =
            new Set(
                customerNumberList.map(
                    number =>
                        number.phone_number
                )
            );

        const filteredAvailableNumbers =
            availableNumbers.filter(
                number =>
                    !customerPhoneSet.has(
                        number.phone_number
                    )
            );

        /*
         * Customer's own number comes first.
         * SignalWire's available numbers come after it.
         */
        return res.json({
            success: true,
            numbers: [
                ...customerNumberList,
                ...filteredAvailableNumbers
            ]
        });

    } catch (error) {
        console.error(
            "Phone numbers GET error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to load phone numbers."
        });
    }
});

// =========================================================
// DIALEAZE PHONE NUMBER - RESERVE BEFORE PAYMENT
// =========================================================

app.post("/api/phone-numbers/claim", async (req, res) => {
    try {

        // ---------------------------------------------------------
        // AUTHENTICATE CUSTOMER
        // ---------------------------------------------------------

        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }


        // ---------------------------------------------------------
        // GET REQUESTED PHONE NUMBER
        // ---------------------------------------------------------

        const phoneNumber =
            String(
                req.body?.phoneNumber ||
                req.body?.phone_number ||
                ""
            ).trim();


        if (!phoneNumber) {
            return res.status(400).json({
                success: false,
                error: "Phone number is required."
            });
        }


        // ---------------------------------------------------------
        // BASIC E.164 VALIDATION
        // ---------------------------------------------------------

        if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber)) {
            return res.status(400).json({
                success: false,
                error: "Invalid phone number format."
            });
        }


        // ---------------------------------------------------------
        // CHECK WHETHER THIS CUSTOMER ALREADY HAS AN
        // ASSIGNED NUMBER
        // ---------------------------------------------------------

        const assignedResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/phone_numbers` +
            `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
            `&status=eq.assigned` +
            `&select=id,phone_number` +
            `&limit=1`,
            {
                method: "GET",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );


        const assignedData =
            await assignedResponse.json();


        if (!assignedResponse.ok) {
            console.error(
                "Assigned phone lookup failed:",
                assignedData
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to check your existing phone number."
            });
        }


        if (
            Array.isArray(assignedData) &&
            assignedData.length > 0
        ) {
            return res.status(409).json({
                success: false,
                error:
                    "Your Dialeaze account already has a phone number assigned."
            });
        }


        // ---------------------------------------------------------
        // CHECK THIS CUSTOMER'S EXISTING RESERVATION
        // ---------------------------------------------------------

        const ownReservationResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/phone_numbers` +
                `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
                `&status=eq.reserved` +
                `&select=id,phone_number,reserved_until` +
                `&order=created_at.desc`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,

                        apikey:
                            SUPABASE_SECRET_KEY,

                        Accept:
                            "application/json"
                    }
                }
            );


        const ownReservations =
            await ownReservationResponse.json();


        if (!ownReservationResponse.ok) {
            console.error(
                "Own reservation lookup failed:",
                ownReservations
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to check your current number reservation."
            });
        }


        // ---------------------------------------------------------
        // REUSE AN ACTIVE RESERVATION FOR THIS CUSTOMER
        // ---------------------------------------------------------

        if (Array.isArray(ownReservations)) {

            const activeOwnReservation =
                ownReservations.find(
                    reservation =>
                        reservation.phone_number === phoneNumber &&
                        reservation.reserved_until &&
                        new Date(
                            reservation.reserved_until
                        ).getTime() > Date.now()
                );


            if (activeOwnReservation) {

                return res.json({
                    success: true,
                    message:
                        "This number is already reserved for you.",

                    phoneNumber:
                        activeOwnReservation.phone_number,

                    reservedUntil:
                        activeOwnReservation.reserved_until
                });
            }
        }


        // ---------------------------------------------------------
        // CHECK WHETHER SOMEONE ELSE ALREADY RESERVED THIS NUMBER
        // ---------------------------------------------------------

        const existingResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/phone_numbers` +
                `?phone_number=eq.${encodeURIComponent(phoneNumber)}` +
                `&status=in.(reserved,assigned)` +
                `&select=id,user_id,status,reserved_until`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,

                        apikey:
                            SUPABASE_SECRET_KEY,

                        Accept:
                            "application/json"
                    }
                }
            );


        const existingNumbers =
            await existingResponse.json();


        if (!existingResponse.ok) {
            console.error(
                "Phone reservation availability check failed:",
                existingNumbers
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to verify whether this number is available."
            });
        }


        // ---------------------------------------------------------
        // ACTIVE RESERVATION / ASSIGNMENT EXISTS
        // ---------------------------------------------------------

        if (
            Array.isArray(existingNumbers) &&
            existingNumbers.length > 0
        ) {

            const activeExisting =
                existingNumbers.find(number => {

                    if (
                        number.status === "assigned"
                    ) {
                        return true;
                    }

                    if (
                        number.status === "reserved" &&
                        number.reserved_until
                    ) {
                        return (
                            new Date(
                                number.reserved_until
                            ).getTime() > Date.now()
                        );
                    }

                    return false;
                });


            if (activeExisting) {

                return res.status(409).json({
                    success: false,
                    error:
                        "This phone number has already been reserved or assigned. Please choose another number."
                });
            }
        }


        // ---------------------------------------------------------
        // CREATE 30-MINUTE RESERVATION
        // ---------------------------------------------------------

        const reservedUntil =
            new Date(
                Date.now() +
                (30 * 60 * 1000)
            ).toISOString();


        const reservationResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/phone_numbers`,
                {
                    method: "POST",

                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,

                        apikey:
                            SUPABASE_SECRET_KEY,

                        "Content-Type":
                            "application/json",

                        Prefer:
                            "return=representation"
                    },

                    body:
                        JSON.stringify({
                            user_id:
                                auth.user.id,

                            phone_number:
                                phoneNumber,

                            status:
                                "reserved",

                            reserved_until:
                                reservedUntil
                        })
                }
            );


        const reservationData =
            await reservationResponse.json();


        if (!reservationResponse.ok) {

            console.error(
                "Phone number reservation failed:",
                reservationData
            );

            return res.status(
                reservationResponse.status
            ).json({
                success: false,
                error:
                    reservationData?.message ||
                    reservationData?.details ||
                    "Unable to reserve this phone number."
            });
        }


        // ---------------------------------------------------------
        // SUCCESS
        // ---------------------------------------------------------

        console.log(
            "📞 DIALEAZE PHONE NUMBER RESERVED:",
            {
                userId:
                    auth.user.id,

                phoneNumber,

                reservedUntil
            }
        );


        return res.json({
            success: true,

            message:
                "Phone number reserved for 30 minutes.",

            phoneNumber,

            reservedUntil,

            reservation:
                Array.isArray(reservationData)
                    ? reservationData[0]
                    : reservationData
        });


    } catch (error) {

        console.error(
            "Phone number reservation error:",
            error
        );


        return res.status(500).json({
            success: false,
            error:
                "Unable to reserve the selected phone number."
        });
    }
});
// =========================================================
// DIALEAZE BILLING - PROVISION ACCOUNT AFTER PAYMENT
// =========================================================
// =========================================================
// SAFEPAY SUBSCRIPTION CHECKOUT
// =========================================================

const SAFEPAY_HOST =
    process.env.SAFEPAY_HOST ||
    "https://sandbox.api.getsafepay.com";

const SAFEPAY_CHECKOUT_HOST =
    process.env.SAFEPAY_CHECKOUT_HOST ||
    "https://sandbox.api.getsafepay.com/checkout/auth/login";

const SAFEPAY_ENV =
    process.env.SAFEPAY_ENV ||
    "sandbox";

const SAFEPAY_PLAN_ID =
    process.env.SAFEPAY_PLAN_ID;

    const safepay = new Safepay({
    environment: SAFEPAY_ENV,

    apiKey:
        process.env.SAFEPAY_PUBLIC_KEY,

    v1Secret:
        process.env.SAFEPAY_SECRET_KEY,

    webhookSecret:
        process.env.SAFEPAY_WEBHOOK_SECRET
});
function verahJ91ZuNL8Y2px8iYciYeHN8sfSh5eXH8(
    secret,
    rawBody,
    receivedSignature
) {
    if (
        !secret ||
        !receivedSignature ||
        !Buffer.isBuffer(rawBody)
    ) {
        return false;
    }

    try {

        const event =
            JSON.parse(
                rawBody.toString("utf8")
            );

        const received =
            String(receivedSignature).trim();

        const dataPayload =
            JSON.stringify(event?.data);

        const eventPayload =
            JSON.stringify(event);

        // KEY A — secret exactly as stored
        const keyA =
            Buffer.from(secret, "utf8");

        // KEY B — Base64-decoded secret
        let keyB = null;

        try {
            keyB =
                Buffer.from(secret, "base64");
        } catch (e) {
            keyB = null;
        }

        // NORMAL SECRET
        const aData =
            crypto
                .createHmac("sha512", keyA)
                .update(dataPayload, "utf8")
                .digest("hex");

        const aRaw =
            crypto
                .createHmac("sha512", keyA)
                .update(rawBody)
                .digest("hex");

        const aEvent =
            crypto
                .createHmac("sha512", keyA)
                .update(eventPayload, "utf8")
                .digest("hex");

        // DECODED SECRET
        let bData = "";
        let bRaw = "";
        let bEvent = "";

        if (keyB && keyB.length > 0) {

            bData =
                crypto
                    .createHmac("sha512", keyB)
                    .update(dataPayload, "utf8")
                    .digest("hex");

            bRaw =
                crypto
                    .createHmac("sha512", keyB)
                    .update(rawBody)
                    .digest("hex");

            bEvent =
                crypto
                    .createHmac("sha512", keyB)
                    .update(eventPayload, "utf8")
                    .digest("hex");
        }

        console.log(
            "========== SAFEPAY HMAC TEST =========="
        );

        console.log({

            receivedLength:
                received.length,

            secretLength:
                secret.length,

            base64DecodedKeyLength:
                keyB
                    ? keyB.length
                    : 0,

            normalSecret_data:
                received === aData,

            normalSecret_raw:
                received === aRaw,

            normalSecret_event:
                received === aEvent,

            decodedSecret_data:
                received === bData,

            decodedSecret_raw:
                received === bRaw,

            decodedSecret_event:
                received === bEvent

        });

        console.log(
            "========================================"
        );

        return (
            received === aData ||
            received === aRaw ||
            received === aEvent ||
            received === bData ||
            received === bRaw ||
            received === bEvent
        );

    } catch (error) {

        console.error(
            "Safepay HMAC diagnostic error:",
            error
        );

        return false;
    }
}


// =========================================================
// CREATE SAFEPAY SUBSCRIPTION CHECKOUT
// =========================================================

app.post("/api/safepay/create-checkout", async (req, res) => {

    try {

        // -----------------------------------------------------
        // AUTHENTICATE Dialeaze USER
        // -----------------------------------------------------

        const auth =
            await authenticateRequest(req);

        if (!auth.success) {

            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });

        }


        // -----------------------------------------------------
        // CHECK SAFEPAY CONFIGURATION
        // -----------------------------------------------------

        if (
            !process.env.SAFEPAY_SECRET_KEY ||
            !SAFEPAY_PLAN_ID
        ) {

            console.error(
                "Safepay configuration is missing."
            );

            return res.status(500).json({
                success: false,
                error:
                    "Safepay configuration is missing on the server."
            });

        }


        // -----------------------------------------------------
        // GET CUSTOMER INFORMATION
        // -----------------------------------------------------

        const customerEmail =
            String(
                auth.user?.email || ""
            ).trim();


        if (!customerEmail) {

            return res.status(400).json({
                success: false,
                error:
                    "Your Dialeaze account does not have an email address."
            });

        }


        // -----------------------------------------------------
        // GET SELECTED PHONE NUMBER
        // -----------------------------------------------------

        const phoneNumber =
            String(
                req.body?.phoneNumber || ""
            ).trim();


        if (!phoneNumber) {

            return res.status(400).json({
                success: false,
                error:
                    "A Dialeaze phone number is required."
            });

        }


        console.log(
            "Creating Safepay subscription checkout:",
            {
                userId: auth.user.id,
                email: customerEmail,
                phoneNumber,
                planId: SAFEPAY_PLAN_ID
            }
        );

// -----------------------------------------------------
// STEP 1: CREATE SAFEPAY AUTH TOKEN
// -----------------------------------------------------

let safepayAuthToken;

try {

    safepayAuthToken =
        await safepay.authorization.create();

    console.log(
        "Safepay authentication token created successfully."
    );

} catch (safepayError) {

    console.error(
        "Safepay authorization error:",
        safepayError?.response?.data ||
        safepayError?.message ||
        safepayError
    );

    return res.status(500).json({
        success: false,
        error:
            "Unable to create Safepay authentication token."
    });

}

console.log(
    "Safepay authentication token created successfully."
);
        // -----------------------------------------------------
        // STEP 2: CREATE INTERNAL REFERENCE
        // -----------------------------------------------------

        const reference =
            "DLZ-" +
            auth.user.id +
            "-" +
            Date.now();

// -----------------------------------------------------
// SAVE CHECKOUT SESSION BEFORE REDIRECTING TO SAFEPAY
// -----------------------------------------------------

const checkoutSessionResponse =
    await fetch(
        `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions`,
        {
            method: "POST",

            headers: {
                Authorization:
                    `Bearer ${SUPABASE_SECRET_KEY}`,

                apikey:
                    SUPABASE_SECRET_KEY,

                "Content-Type":
                    "application/json",

                Prefer:
                    "return=minimal"
            },

            body:
                JSON.stringify({
                    reference,

                    user_id:
                        auth.user.id,

                    phone_number:
                        phoneNumber,

                    plan:
                        "solo",

                    plan_id:
                        SAFEPAY_PLAN_ID,

                    status:
                        "pending"
                })
        }
    );

const checkoutSessionText =
    await checkoutSessionResponse.text();

if (!checkoutSessionResponse.ok) {

    console.error(
        "Safepay checkout session could not be saved:",
        checkoutSessionResponse.status,
        checkoutSessionText
    );

    return res.status(500).json({
        success: false,
        error:
            "Unable to prepare your Safepay subscription."
    });
}

console.log(
    "Safepay checkout session saved:",
    {
        reference,
        userId:
            auth.user.id,
        phoneNumber,
        plan:
            "solo"
    }
);
        // -----------------------------------------------------
        // STEP 3: BUILD SAFEPAY CHECKOUT URL
        // -----------------------------------------------------

       // -----------------------------------------------------
// STEP 3: CREATE SAFEPAY SUBSCRIPTION CHECKOUT
// -----------------------------------------------------

let checkoutUrl;

try {

    const checkoutParams = new URLSearchParams({
        plan_id: SAFEPAY_PLAN_ID,
        auth_token: safepayAuthToken,
        env: SAFEPAY_ENV,
        cancel_url: "https://dialeaze.com/checkout/?payment=cancelled",
        redirect_url: "https://dialeaze.com/dashboard/?payment=success",
        reference
    });

    const checkoutHost = SAFEPAY_CHECKOUT_HOST.replace(/\/+$/, "");

    checkoutUrl = `${checkoutHost}?${checkoutParams.toString()}`;

    console.log(
        "Safepay subscription checkout URL created successfully."
    );

}  catch (safepayError) {

    console.error(
        "Safepay subscription checkout error:",
        safepayError?.response?.data ||
        safepayError?.message ||
        safepayError
    );

    return res.status(500).json({
        success: false,
        error: "Unable to create Safepay subscription checkout."
    });
}

console.log(
            "Safepay checkout URL created successfully.",
            {
                reference,
                userId: auth.user.id,
                planId: SAFEPAY_PLAN_ID
            }
        );


        // -----------------------------------------------------
        // RETURN CHECKOUT URL TO FRONTEND
        // -----------------------------------------------------

        return res.json({

            success: true,

            checkoutUrl,

            reference,

            planId:
                SAFEPAY_PLAN_ID,

            phoneNumber

        });


    } catch (error) {

        console.error(
            "Safepay checkout creation error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to create Safepay checkout."
        });

    }

});

app.post("/api/billing/provision", async (req, res) => {
    let paymentCode = null;
    let provisioningStarted = false;
    let purchasedSignalWireNumberId = null;
    let createdSignalWireSubscriberId = null;

    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        paymentCode =
            String(req.body?.code || "")
                .trim()
                .toUpperCase();

        if (!paymentCode) {
            return res.status(400).json({
                success: false,
                error: "Payment code is required."
            });
        }

        if (
            !SUPABASE_URL ||
            !SUPABASE_SECRET_KEY ||
            !SIGNALWIRE_SPACE_NAME ||
            !SIGNALWIRE_PROJECT_ID ||
            !SIGNALWIRE_API_TOKEN
        ) {
            console.error(
                "âŒ Provisioning configuration is missing."
            );

            return res.status(500).json({
                success: false,
                error: "Provisioning configuration is missing on the server."
            });
        }

        const customerEmail =
            String(auth.user?.email || "").trim();

        if (!customerEmail) {
            return res.status(400).json({
                success: false,
                error:
                    "Your Dialeaze account does not have an email address."
            });
        }

        console.log(
            "ðŸš€ Starting Dialeaze provisioning:",
            {
                userId: auth.user.id,
                email: customerEmail,
                paymentCode
            }
        );


        // =====================================================
        // STEP 1: LOCK PAYMENT + RESERVED PHONE NUMBER
        // =====================================================

        const beginResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/rpc/begin_dialeaze_provisioning`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    apikey: SUPABASE_SECRET_KEY,
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`
                },
                body: JSON.stringify({
                    p_code: paymentCode,
                    p_user_id: auth.user.id
                })
            }
        );

        const beginData = await beginResponse.json();

        if (!beginResponse.ok) {
            console.error(
                "âŒ Begin provisioning RPC error:",
                beginData
            );

            return res.status(500).json({
                success: false,
                error:
                    beginData?.message ||
                    beginData?.error ||
                    "Unable to begin account provisioning."
            });
        }

        if (!beginData?.success) {
            return res.status(400).json({
                success: false,
                error:
                    beginData?.error ||
                    "Payment verification could not begin."
            });
        }

        provisioningStarted = true;

        const reservedPhoneNumber =
            String(beginData.phone_number || "").trim();

        if (!reservedPhoneNumber) {
            throw new Error(
                "Provisioning did not return a reserved phone number."
            );
        }

        console.log(
            "ðŸ“Œ Provisioning locked payment and phone reservation:",
            {
                userId: auth.user.id,
                phoneNumber: reservedPhoneNumber,
                plan: beginData.plan
            }
        );


        // =====================================================
        // SIGNALWIRE AUTH
        // =====================================================

        const signalWireAuth = Buffer.from(
            `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
        ).toString("base64");


        // =====================================================
        // STEP 2: PURCHASE THE RESERVED PHONE NUMBER
        // =====================================================

        console.log(
            "ðŸ“ž Purchasing SignalWire phone number:",
            reservedPhoneNumber
        );

        const purchaseResponse = await fetch(
            `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/relay/rest/phone_numbers`,
            {
                method: "POST",
                headers: {
                    Authorization:
                        `Basic ${signalWireAuth}`,
                    "Content-Type": "application/json",
                    Accept: "application/json"
                },
                body: JSON.stringify({
                    number: reservedPhoneNumber
                })
            }
        );

        const purchaseData =
            await purchaseResponse.json();

        if (!purchaseResponse.ok) {
            console.error(
                "âŒ SignalWire phone number purchase failed:",
                purchaseData
            );

            throw new Error(
                purchaseData?.message ||
                purchaseData?.error ||
                "SignalWire could not purchase the reserved phone number."
            );
        }

        purchasedSignalWireNumberId =
            purchaseData?.id || null;

        if (!purchasedSignalWireNumberId) {
            throw new Error(
                "SignalWire purchased the number but did not return a phone number ID."
            );
        }
// ================================================
// SAVE PHONE NUMBER ID FOR CRASH RECOVERY
// ================================================

const saveNumberIdResponse = await fetch(
    `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
    `?reference=eq.${encodeURIComponent(reference)}` +
    `&status=eq.provisioning`,
    {
        method: "PATCH",
        headers: {
            Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
            apikey: SUPABASE_SECRET_KEY,
            "Content-Type": "application/json",
            Prefer: "return=representation"
        },
        body: JSON.stringify({
            signalwire_number_id: purchasedSignalWireNumberId,
            provisioning_step: "phone_number_purchased",
            provisioning_started_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        })
    }
);

if (!saveNumberIdResponse.ok) {
    throw new Error(
        "Could not save SignalWire phone number ID: " +
        await saveNumberIdResponse.text()
    );
}

const savedNumberRows = await saveNumberIdResponse.json();

if (!Array.isArray(savedNumberRows) || savedNumberRows.length !== 1) {
    throw new Error(
        "SignalWire phone number ID was not saved to exactly one checkout session."
    );
}
        console.log(
            "âœ… SignalWire phone number purchased:",
            {
                id: purchasedSignalWireNumberId,
                number:
                    purchaseData?.number ||
                    reservedPhoneNumber
            }
        );


        // =====================================================
        // STEP 3: CREATE SIGNALWIRE SUBSCRIBER
        // =====================================================

        console.log(
            "ðŸ‘¤ Creating SignalWire Subscriber:",
            customerEmail
        );

        const subscriberResponse = await fetch(
            `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/fabric/resources/subscribers`,
            {
                method: "POST",
                headers: {
                    Authorization:
                        `Basic ${signalWireAuth}`,
                    "Content-Type": "application/json",
                    Accept: "application/json"
                },
                body: JSON.stringify({
                    email: customerEmail
                })
            }
        );

        const subscriberData =
            await subscriberResponse.json();

        if (!subscriberResponse.ok) {
            console.error(
                "âŒ SignalWire Subscriber creation failed:",
                subscriberData
            );

            throw new Error(
                subscriberData?.message ||
                subscriberData?.error ||
                "SignalWire could not create the Subscriber."
            );
        }

        createdSignalWireSubscriberId =
            subscriberData?.subscriber?.id ||
            subscriberData?.subscriber_id ||
            subscriberData?.id ||
            null;

        if (!createdSignalWireSubscriberId) {
            throw new Error(
                "SignalWire created the Subscriber but did not return its ID."
            );
        }
// ================================================
// SAVE SUBSCRIBER ID FOR CRASH RECOVERY
// ================================================

const saveSubscriberResponse = await fetch(
    `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
    `?reference=eq.${encodeURIComponent(reference)}` +
    `&status=eq.provisioning`,
    {
        method: "PATCH",
        headers: {
            Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
            apikey: SUPABASE_SECRET_KEY,
            "Content-Type": "application/json",
            Prefer: "return=representation"
        },
        body: JSON.stringify({
            signalwire_subscriber_id: createdSignalWireSubscriberId,
            provisioning_step: "subscriber_created",
            updated_at: new Date().toISOString()
        })
    }
);

if (!saveSubscriberResponse.ok) {
    throw new Error(
        "Could not save SignalWire subscriber ID: " +
        await saveSubscriberResponse.text()
    );
}

const savedSubscriberRows = await saveSubscriberResponse.json();

if (
    !Array.isArray(savedSubscriberRows) ||
    savedSubscriberRows.length !== 1
) {
    throw new Error(
        "SignalWire subscriber ID was not saved to exactly one checkout session."
    );
}
        console.log(
            "âœ… SignalWire Subscriber created:",
            {
                subscriberId:
                    createdSignalWireSubscriberId
            }
        );


        // =====================================================
        // STEP 4: FINALIZE SUPABASE PROVISIONING
        // =====================================================

        const finalizeResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/rpc/finalize_dialeaze_provisioning`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    apikey: SUPABASE_SECRET_KEY,
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`
                },
                body: JSON.stringify({
                    p_code: paymentCode,
                    p_user_id: auth.user.id,
                    p_phone_number:
                        reservedPhoneNumber,
                    p_signalwire_number_id:
                        purchasedSignalWireNumberId,
                    p_signalwire_subscriber_id:
                        createdSignalWireSubscriberId
                })
            }
        );

        const finalizeData =
            await finalizeResponse.json();

        if (!finalizeResponse.ok) {
            console.error(
                "âŒ Finalize provisioning RPC error:",
                finalizeData
            );

            throw new Error(
                finalizeData?.message ||
                finalizeData?.error ||
                "Unable to finalize Dialeaze provisioning."
            );
        }

        if (!finalizeData?.success) {
            throw new Error(
                finalizeData?.error ||
                "Dialeaze provisioning could not be finalized."
            );
        }


        // =====================================================
        // SUCCESS
        // =====================================================

        provisioningStarted = false;

        console.log(
            "ðŸŽ‰ DIALEAZE PROVISIONING COMPLETE:",
            {
                userId: auth.user.id,
                phoneNumber: reservedPhoneNumber,
                subscriberId:
                    createdSignalWireSubscriberId,
                signalWireNumberId:
                    purchasedSignalWireNumberId
            }
        );

        return res.json({
            success: true,
            message:
                "Your Dialeaze account has been successfully provisioned.",
            plan: finalizeData.plan,
            status: finalizeData.status,
            phoneNumber:
                finalizeData.phone_number ||
                reservedPhoneNumber,
            signalwireSubscriberId:
                createdSignalWireSubscriberId,
            signalwireNumberId:
                purchasedSignalWireNumberId
        });


    } catch (error) {

        console.error(
            "âŒ Dialeaze provisioning failed:",
            error
        );


        // =====================================================
        // ROLLBACK SIGNALWIRE SUBSCRIBER
        // =====================================================

        if (createdSignalWireSubscriberId) {
            try {

                const deleteSubscriberResponse =
                    await fetch(
                        `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/fabric/resources/subscribers/${encodeURIComponent(
                            createdSignalWireSubscriberId
                        )}`,
                        {
                            method: "DELETE",
                            headers: {
                                Authorization:
                                    `Basic ${Buffer.from(
                                        `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
                                    ).toString("base64")}`,
                                Accept: "application/json"
                            }
                        }
                    );

                if (
                    deleteSubscriberResponse.ok ||
                    deleteSubscriberResponse.status === 204
                ) {
                    console.log(
                        "â†©ï¸ SignalWire Subscriber rolled back:",
                        createdSignalWireSubscriberId
                    );
                } else {
                    const rollbackData =
                        await deleteSubscriberResponse
                            .text();

                    console.error(
                        "âŒ Failed to roll back SignalWire Subscriber:",
                        rollbackData
                    );
                }

            } catch (rollbackError) {
                console.error(
                    "âŒ Subscriber rollback exception:",
                    rollbackError
                );
            }
        }


        // =====================================================
        // ROLLBACK SIGNALWIRE PHONE NUMBER
        // =====================================================

        if (purchasedSignalWireNumberId) {
            try {

                const releaseNumberResponse =
                    await fetch(
                        `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/relay/rest/phone_numbers/${encodeURIComponent(
                            purchasedSignalWireNumberId
                        )}`,
                        {
                            method: "DELETE",
                            headers: {
                                Authorization:
                                    `Basic ${Buffer.from(
                                        `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
                                    ).toString("base64")}`,
                                Accept: "application/json"
                            }
                        }
                    );

                if (
                    releaseNumberResponse.ok ||
                    releaseNumberResponse.status === 204
                ) {
                    console.log(
                        "â†©ï¸ SignalWire phone number rolled back:",
                        purchasedSignalWireNumberId
                    );
                } else {
                    const rollbackData =
                        await releaseNumberResponse
                            .text();

                    console.error(
                        "âŒ Failed to release SignalWire phone number:",
                        rollbackData
                    );
                }

            } catch (rollbackError) {
                console.error(
                    "âŒ Phone number rollback exception:",
                    rollbackError
                );
            }
        }


        // =====================================================
        // ROLLBACK SUPABASE PAYMENT STATE
        // =====================================================

        if (provisioningStarted && paymentCode) {
            try {

                const cancelResponse =
                    await fetch(
                        `${SUPABASE_URL}/rest/v1/rpc/cancel_dialeaze_provisioning`,
                        {
                            method: "POST",
                            headers: {
                                "Content-Type":
                                    "application/json",
                                apikey:
                                    SUPABASE_SECRET_KEY,
                                Authorization:
                                    `Bearer ${SUPABASE_SECRET_KEY}`
                            },
                            body: JSON.stringify({
                                p_code: paymentCode,
                                p_user_id: auth?.user?.id
                            })
                        }
                    );

                const cancelData =
                    await cancelResponse.json();

                console.log(
                    "â†©ï¸ Provisioning payment rollback:",
                    cancelData
                );

            } catch (rollbackError) {
                console.error(
                    "âŒ Payment rollback exception:",
                    rollbackError
                );
            }
        }


        return res.status(500).json({
            success: false,
            error:
                "Dialeaze provisioning could not be completed. No calling access was activated."
        });
    }
});
// =========================================================
// DIALEAZE BILLING - REDEEM PAYMENT CODE
// =========================================================

app.post("/api/billing/redeem-code", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const code =
            String(req.body?.code || "")
                .trim()
                .toUpperCase();

        if (!code) {
            return res.status(400).json({
                success: false,
                error: "Payment code is required."
            });
        }

        if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
            console.error(
                "âŒ Billing: Supabase server configuration is missing."
            );

            return res.status(500).json({
                success: false,
                error: "Billing configuration is missing on the server."
            });
        }

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/rpc/redeem_dialeaze_payment_code`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    apikey: SUPABASE_SECRET_KEY,
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`
                },
                body: JSON.stringify({
                    p_code: code,
                    p_user_id: auth.user.id
                })
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Payment code RPC error:",
                data
            );

            return res.status(500).json({
                success: false,
                error:
                    data?.message ||
                    data?.error ||
                    "Unable to verify payment code."
            });
        }

        if (!data || data.success !== true) {
            return res.status(400).json({
                success: false,
                error:
                    data?.error ||
                    "Invalid or unavailable payment code."
            });
        }

        console.log(
            "ðŸ’³ Dialeaze payment code redeemed successfully:",
            {
                userId: auth.user.id,
                plan: data.plan,
                status: data.status
            }
        );

        return res.json({
            success: true,
            message: "Payment verified successfully.",
            plan: data.plan,
            status: data.status
        });

    } catch (error) {
        console.error(
            "âŒ Payment code redemption error:",
            error
        );

        return res.status(500).json({
            success: false,
            error: "Unable to verify payment code."
        });
    }
});
// =========================================================
// BUSINESS TEAM — INVITE MEMBER
// =========================================================
//
// Business owners/admins can invite a new team member.
//
// The invitation:
// 1. Verifies Business + Owner/Admin permissions.
// 2. Creates the Supabase Auth invitation.
// 3. Sends the Supabase invitation email.
// 4. Creates the organization membership.
//
// No SignalWire Subscriber or phone number is created here.
// Those remain tied to paid seat/number provisioning.
// =========================================================

app.post(
    "/api/organization/invite",
    async (req, res) => {
        try {
            const access =
                await requireOrganizationAdmin(req);

            if (!access.success) {
                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });
            }

            const subscription =
                await getUserSubscription(
                    access.user.id
                );

            if (
                !subscriptionIsBusiness(subscription)
                ||
                !subscriptionAllowsService(
                    subscription
                )
            ) {
                return res.status(403).json({
                    success: false,
                    error:
                        "Team management is available on the Dialeaze Business plan."
                });
            }

            const email = String(
                req.body?.email || ""
            )
                .trim()
                .toLowerCase();

            const fullName = String(
                req.body?.fullName || ""
            ).trim();

            const role = String(
                req.body?.role || "member"
            )
                .trim()
                .toLowerCase();

            if (!email) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Team member email is required."
                });
            }

            if (
                !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
                    email
                )
            ) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Please enter a valid email address."
                });
            }

            if (
                role !== "member" &&
                role !== "admin"
            ) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Team member role must be Member or Admin."
                });
            }

            // Only the organization owner can invite an Admin.
            if (
                role === "admin" &&
                String(
                    access.organization.role
                ).toLowerCase() !== "owner"
            ) {
                return res.status(403).json({
                    success: false,
                    error:
                        "Only the organization owner can invite an Admin."
                });
            }

            // Never allow the owner/admin to invite themselves.
            if (
                String(
                    access.user.email || ""
                )
                    .trim()
                    .toLowerCase() === email
            ) {
                return res.status(400).json({
                    success: false,
                    error:
                        "That email address already belongs to you."
                });
            }

            // Check whether this email is already
            // connected to this organization.
            const existingResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members` +
                    `?organization_id=eq.${encodeURIComponent(
                        access.organization.id
                    )}` +
                    `&email=ilike.${encodeURIComponent(
                        email
                    )}` +
                    `&select=id,email,status` +
                    `&limit=1`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            Accept:
                                "application/json"
                        }
                    }
                );

            const existingMembers =
                await existingResponse.json();

            if (!existingResponse.ok) {
                throw new Error(
                    existingMembers?.message ||
                    "Unable to check existing team members."
                );
            }

            if (
                Array.isArray(existingMembers) &&
                existingMembers.length > 0
            ) {
                return res.status(409).json({
                    success: false,
                    error:
                        "This email address is already connected to your team."
                });
            }

            if (!SUPABASE_SECRET_KEY) {
                return res.status(500).json({
                    success: false,
                    error:
                        "Supabase server configuration is missing."
                });
            }

            // Ask Supabase Auth to create the invitation
            // and send the invitation email.
            const inviteResponse =
                await fetch(
                    `${SUPABASE_URL}/auth/v1/invite`,
                    {
                        method: "POST",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            "Content-Type":
                                "application/json",
                                Accept:
        "application/json"
                        },
                        body: JSON.stringify({
                            email,
                            data: {
                                full_name:
                                    fullName,

                                dialeaze_organization_id:
                                    access.organization.id,

                                dialeaze_invited_role:
                                    role
                            },

                            redirect_to:
    "https://dialeaze.com/invitation/"
                        })
                    }
                );

           const inviteResponseText = await inviteResponse.text();

let inviteData;

try {
    inviteData =
        JSON.parse(inviteResponseText);} catch (parseError) {
    console.error(
        "Supabase invitation returned non-standard JSON:",
        inviteResponseText
    );

    return res.status(502).json({
        success: false,
        error:
            "Supabase returned an unexpected invitation response.",
        details:
            inviteResponseText
    });
}

            if (!inviteResponse.ok) {
                console.error(
                    "Supabase team invitation error:",
                    inviteData
                );

                const duplicate =
                    String(
                        inviteData?.msg ||
                        inviteData?.message ||
                        inviteData?.error_description ||
                        ""
                    ).toLowerCase();

                if (
                    duplicate.includes("already") ||
                    duplicate.includes("exists") ||
                    duplicate.includes("registered")
                ) {
                    return res.status(409).json({
                        success: false,
                        error:
                            "This email address is already registered. Use a different email address."
                    });
                }

                return res.status(
                    inviteResponse.status >= 400 &&
                    inviteResponse.status < 600
                        ? inviteResponse.status
                        : 502
                ).json({
                    success: false,
                    error:
                        inviteData?.msg ||
                        inviteData?.message ||
                        inviteData?.error_description ||
                        "Unable to send the team invitation."
                });
            }

            const invitedUserId =
                inviteData?.id ||
                inviteData?.user?.id ||
                null;

            if (!invitedUserId) {
                throw new Error(
                    "Supabase created the invitation but did not return a user ID."
                );
            }

            // Connect the invited Auth user
            // to this Dialeaze organization.
            const memberResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members`,
                    {
                        method: "POST",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            "Content-Type":
                                "application/json",
                            Prefer:
                                "return=representation"
                        },
                        body: JSON.stringify({
                            organization_id:
                                access.organization.id,

                            user_id:
                                invitedUserId,

                            email,

                            role,

                            status:
                                "active"
                        })
                    }
                );

            const memberData =
                await memberResponse.json();

            if (!memberResponse.ok) {
                console.error(
                    "Organization member creation failed:",
                    memberData
                );

                return res.status(500).json({
                    success: false,
                    error:
                        "The invitation was created, but the team membership could not be completed. Please do not send another invitation yet."
                });
            }

            return res.status(201).json({
                success: true,

                message:
                    "Team invitation sent successfully.",

                member:
                    Array.isArray(memberData)
                        ? memberData[0]
                        : memberData
            });

        } catch (error) {
            console.error(
                "Organization invite error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    error.message ||
                    "Unable to invite this team member."
            });
        }
    }
);
app.post("/api/call-history", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }
        const areaCode = String(req.query.area_code || "").trim();

if (areaCode && !/^\d{3}$/.test(areaCode)) {
    return res.status(400).json({
        success: false,
        error: "Area code must be exactly 3 digits."
    });
}

        const {
            phoneNumber,
            callerNumber,
            direction,
            status,
            startedAt,
            connectedAt,
            endedAt,
            duration
        } = req.body;

        if (!phoneNumber) {
            return res.status(400).json({
                success: false,
                error: "Phone number is required."
            });
        }

        const callRecord = {
            user_id: auth.user.id,
            phone_number: phoneNumber,
            caller_number: callerNumber || null,
            direction: direction || "outbound",
            status: status || "completed",
            started_at: startedAt || null,
            connected_at: connectedAt || null,
            ended_at: endedAt || null,
            duration: Number(duration) || 0
        };

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/call_history`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${auth.token}`,
                    apikey: SUPABASE_PUBLISHABLE_KEY,
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                },
                body: JSON.stringify(callRecord)
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error("Call history save error:", data);

            return res.status(response.status).json({
                success: false,
                error:
                    data?.message ||
                    "Unable to save call history."
            });
        }

        return res.json({
            success: true,
            call: data?.[0] || callRecord
        });
    } catch (error) {
        console.error("Call history POST error:", error);

        return res.status(500).json({
            success: false,
            error: "Unable to save call history."
        });
    }
});



// =========================================================
// TEMPORARY MESSAGE STORAGE
// =========================================================

const messages = [];

// =========================================================
// SEND SMS - SIGNALWIRE
// =========================================================

app.post("/api/messages/send", async (req, res) => {
    try {

        const auth =
            await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const to =
            String(
                req.body?.to ||
                ""
            ).trim();

        const text =
            String(
                req.body?.text ||
                ""
            ).trim();

        if (!to) {
            return res.status(400).json({
                success: false,
                error:
                    "Recipient phone number is required."
            });
        }

        if (!text) {
            return res.status(400).json({
                success: false,
                error:
                    "Message text is required."
            });
        }

        // =====================================================
        // GET THIS USER'S ASSIGNED DIALEAZE PHONE NUMBER
        // =====================================================

        const phoneNumberResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/phone_numbers` +
                `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
                `&status=eq.assigned` +
                `&select=phone_number` +
                `&limit=1`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        Accept:
                            "application/json"
                    }
                }
            );

        const phoneNumberData =
            await phoneNumberResponse.json();

        if (
            !phoneNumberResponse.ok ||
            !Array.isArray(phoneNumberData) ||
            !phoneNumberData.length
        ) {
            return res.status(404).json({
                success: false,
                error:
                    "Your Dialeaze phone number could not be found."
            });
        }

        const senderNumber =
            phoneNumberData[0].phone_number;

        if (!senderNumber) {
            return res.status(404).json({
                success: false,
                error:
                    "Your Dialeaze phone number is unavailable."
            });
        }

        // =====================================================
        // SEND THROUGH SIGNALWIRE
        // =====================================================

        const signalWireAuth =
            Buffer.from(
                `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
            ).toString("base64");

        const signalWireResponse =
            await fetch(
                `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/messaging/messages`,
                {
                    method: "POST",

                    headers: {
                        Authorization:
                            `Basic ${signalWireAuth}`,
                        "Content-Type":
                            "application/json",
                        Accept:
                            "application/json"
                    },

                    body: JSON.stringify({
                        from:
                            senderNumber,

                        to:
                            to,

                        body:
                            text
                    })
                }
            );

        const signalWireData =
            await signalWireResponse.json();

        if (!signalWireResponse.ok) {

            console.error(
                "âŒ SignalWire SMS send error:",
                signalWireData
            );

            return res.status(
    signalWireResponse.status
).json({
    success: false,
    error:
        signalWireData?.message ||
        signalWireData?.error ||
        signalWireData?.error_message ||
        "Unable to send SMS through SignalWire.",
    signalWireError:
        signalWireData
});
        }

        // =====================================================
        // SAVE OUTBOUND MESSAGE TO SUPABASE
        // =====================================================

        const messageRecord = {
            user_id:
                auth.user.id,

            provider_message_id:
                signalWireData?.id ||
                signalWireData?.message_id ||
                null,

            from_number:
                signalWireData?.from ||
                senderNumber,

            to_number:
                signalWireData?.to ||
                to,

            body:
                text,

            direction:
                "outbound",

            status:
                signalWireData?.status ||
                "queued",

            is_read:
                true
        };

        const saveResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/messages`,
                {
                    method: "POST",

                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        "Content-Type":
                            "application/json",
                        Prefer:
                            "return=representation"
                    },

                    body:
                        JSON.stringify(
                            messageRecord
                        )
                }
            );

        const savedMessage =
            await saveResponse.json();

        if (!saveResponse.ok) {

            console.error(
                "âŒ Failed to save outbound SMS:",
                savedMessage
            );

            return res.status(500).json({
                success: false,
                error:
                    "Message was sent, but could not be saved to your message history."
            });
        }

        console.log(
            "âœ… SignalWire SMS sent and saved:",
            {
                from: senderNumber,
                to: to
            }
        );

        return res.json({
            success: true,

            message: {
                id:
                    savedMessage?.[0]?.id ||
                    null,

                providerMessageId:
                    messageRecord.provider_message_id,

                from:
                    messageRecord.from_number,

                to:
                    messageRecord.to_number,

                text:
                    messageRecord.body,

                direction:
                    "outbound",

                status:
                    messageRecord.status,

                createdAt:
                    savedMessage?.[0]?.created_at ||
                    new Date().toISOString(),

                isRead:
                    true
            }
        });

    } catch (error) {

        console.error(
            "âŒ SMS sending error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                error?.message ||
                "Unable to send message."
        });
    }
});

// =========================================================
// MARK MESSAGES AS READ - SUPABASE
// =========================================================
// =========================================================
// BUSINESS SHARED INBOX — SEND MESSAGE
// =========================================================
//
// Sends a message from the currently authenticated team
// member to a customer conversation visible in the
// Business Shared Inbox.
//
// The sender is always the authenticated user's assigned
// Dialeaze number.
//
// This does NOT modify /api/messages/send.
// =========================================================

app.post(
    "/api/shared-inbox/send",
    async (req, res) => {

        try {

            // -------------------------------------------------
            // AUTHENTICATE + ORGANIZATION MEMBERSHIP
            // -------------------------------------------------

            const access =
                await requireOrganizationMember(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error:
                        access.error
                });

            }


            // -------------------------------------------------
            // BUSINESS PLAN CHECK
            // -------------------------------------------------

            const subscription =
                await getUserSubscription(
                    access.user.id
                );


            const isBusiness =
                subscriptionIsBusiness(
                    subscription
                ) &&
                subscriptionAllowsService(
                    subscription
                );


            if (!isBusiness) {

                return res.status(403).json({
                    success: false,
                    error:
                        "Shared Inbox messaging is available on the Dialeaze Business plan."
                });

            }


            // -------------------------------------------------
            // ORGANIZATION STATUS
            // -------------------------------------------------

            if (
                String(
                    access.organization.status ||
                    ""
                ).toLowerCase() !== "active"
            ) {

                return res.status(403).json({
                    success: false,
                    error:
                        "Your Dialeaze organization is not active."
                });

            }


            // -------------------------------------------------
            // REQUEST DATA
            // -------------------------------------------------

            const to =
                String(
                    req.body?.to ||
                    ""
                ).trim();


            const text =
                String(
                    req.body?.text ||
                    ""
                ).trim();


            if (!to) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Recipient phone number is required."
                });

            }


            if (!text) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Message text is required."
                });

            }


            if (text.length > 1600) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Message cannot exceed 1600 characters."
                });

            }


            // -------------------------------------------------
            // VERIFY CUSTOMER EXISTS IN THIS ORGANIZATION'S
            // SHARED INBOX
            // -------------------------------------------------

            const memberResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members` +
                    `?organization_id=eq.${encodeURIComponent(
                        access.organization.id
                    )}` +
                    `&status=eq.active` +
                    `&select=user_id`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );


            const memberData =
                await memberResponse.json();


            if (!memberResponse.ok) {

                console.error(
                    "Shared Inbox send member lookup error:",
                    memberData
                );

                return res.status(500).json({
                    success: false,
                    error:
                        "Unable to verify the shared conversation."
                });

            }


            const memberUserIds =
                Array.isArray(memberData)
                    ? memberData
                        .map(
                            member =>
                                member.user_id
                        )
                        .filter(Boolean)
                    : [];


            if (!memberUserIds.length) {

                return res.status(404).json({
                    success: false,
                    error:
                        "No active team members were found."
                });

            }


            // -------------------------------------------------
            // VERIFY THIS PHONE BELONGS TO A SHARED
            // CONVERSATION
            // -------------------------------------------------

            const userIdFilter =
                memberUserIds
                    .map(
                        id =>
                            `"${String(id).replace(
                                /"/g,
                                '\\"'
                            )}"`
                    )
                    .join(",");


            const existingMessageResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/messages` +
                    `?user_id=in.(${encodeURIComponent(
                        userIdFilter
                    )})` +
                    `&or=(` +
                        `from_number.eq.${encodeURIComponent(to)}` +
                        `,to_number.eq.${encodeURIComponent(to)}` +
                    `)` +
                    `&select=id` +
                    `&limit=1`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );


            const existingMessageData =
                await existingMessageResponse.json();


            if (
                !existingMessageResponse.ok
            ) {

                console.error(
                    "Shared Inbox send conversation verification error:",
                    existingMessageData
                );

                return res.status(500).json({
                    success: false,
                    error:
                        "Unable to verify the customer conversation."
                });

            }


            if (
                !Array.isArray(
                    existingMessageData
                ) ||
                !existingMessageData.length
            ) {

                return res.status(404).json({
                    success: false,
                    error:
                        "This customer conversation is not available in your Shared Inbox."
                });

            }


            // -------------------------------------------------
            // GET CURRENT USER'S ASSIGNED DIALEAZE NUMBER
            // -------------------------------------------------

            const phoneNumberResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/phone_numbers` +
                    `?user_id=eq.${encodeURIComponent(
                        access.user.id
                    )}` +
                    `&status=eq.assigned` +
                    `&select=phone_number` +
                    `&limit=1`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );


            const phoneNumberData =
                await phoneNumberResponse.json();


            if (
                !phoneNumberResponse.ok ||
                !Array.isArray(
                    phoneNumberData
                ) ||
                !phoneNumberData.length
            ) {

                return res.status(404).json({
                    success: false,
                    error:
                        "Your Dialeaze phone number could not be found."
                });

            }


            const senderNumber =
                phoneNumberData[0].phone_number;


            if (!senderNumber) {

                return res.status(404).json({
                    success: false,
                    error:
                        "Your Dialeaze phone number is unavailable."
                });

            }


            // -------------------------------------------------
            // SEND THROUGH SIGNALWIRE
            // -------------------------------------------------

            const signalWireAuth =
                Buffer.from(
                    `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
                ).toString("base64");


            const signalWireResponse =
                await fetch(
                    `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/messaging/messages`,
                    {
                        method: "POST",

                        headers: {
                            Authorization:
                                `Basic ${signalWireAuth}`,

                            "Content-Type":
                                "application/json",

                            Accept:
                                "application/json"
                        },

                        body:
                            JSON.stringify({

                                from:
                                    senderNumber,

                                to:
                                    to,

                                body:
                                    text

                            })
                    }
                );


            const signalWireData =
                await signalWireResponse.json();


            if (!signalWireResponse.ok) {

                console.error(
                    "Shared Inbox SignalWire SMS error:",
                    signalWireData
                );

                return res.status(
                    signalWireResponse.status
                ).json({

                    success: false,

                    error:
                        signalWireData?.message ||
                        signalWireData?.error ||
                        signalWireData?.error_message ||
                        "Unable to send SMS through SignalWire."

                });

            }


            // -------------------------------------------------
            // SAVE MESSAGE
            // -------------------------------------------------

            const messageRecord = {

                user_id:
                    access.user.id,

                provider_message_id:
                    signalWireData?.id ||
                    signalWireData?.message_id ||
                    null,

                from_number:
                    signalWireData?.from ||
                    senderNumber,

                to_number:
                    signalWireData?.to ||
                    to,

                body:
                    text,

                direction:
                    "outbound",

                status:
                    signalWireData?.status ||
                    "queued",

                is_read:
                    true

            };


            const saveResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/messages`,
                    {
                        method: "POST",

                        headers: {

                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            "Content-Type":
                                "application/json",

                            Prefer:
                                "return=representation"

                        },

                        body:
                            JSON.stringify(
                                messageRecord
                            )

                    }
                );


            const savedMessage =
                await saveResponse.json();


            if (!saveResponse.ok) {

                console.error(
                    "Shared Inbox outbound SMS save error:",
                    savedMessage
                );

                return res.status(500).json({

                    success: false,

                    error:
                        "Message was sent, but could not be saved to your Shared Inbox."

                });

            }


            // -------------------------------------------------
            // SUCCESS
            // -------------------------------------------------

            console.log(
                "Shared Inbox SMS sent:",
                {
                    userId:
                        access.user.id,

                    organizationId:
                        access.organization.id,

                    from:
                        senderNumber,

                    to:
                        to
                }
            );


            return res.json({

                success: true,

                message: {

                    id:
                        savedMessage?.[0]?.id ||
                        null,

                    userId:
                        access.user.id,

                    providerMessageId:
                        messageRecord.provider_message_id,

                    from:
                        messageRecord.from_number,

                    to:
                        messageRecord.to_number,

                    text:
                        messageRecord.body,

                    direction:
                        "outbound",

                    status:
                        messageRecord.status,

                    createdAt:
                        savedMessage?.[0]?.created_at ||
                        new Date().toISOString(),

                    isRead:
                        true,

                    owner: {

                        id:
                            access.user.id,

                        name:
                            access.user.full_name ||
                            access.user.email ||
                            "Team member",

                        email:
                            access.user.email ||
                            "",

                        role:
                            access.organization.role ||
                            "member"

                    }

                }

            });


        } catch (error) {

            console.error(
                "Shared Inbox send error:",
                error
            );


            return res.status(500).json({

                success: false,

                error:
                    error?.message ||
                    "Unable to send Shared Inbox message."

            });

        }

    }
);

app.post("/api/messages/read", async (req, res) => {
    try {

        const auth =
            await authenticateRequest(req);

        if (!auth.success) {
            return res.status(
                auth.status
            ).json({
                success: false,
                error: auth.error
            });
        }

        const phone =
            String(
                req.body?.phone ||
                ""
            ).trim();

        if (!phone) {
            return res.status(400).json({
                success: false,
                error:
                    "Phone number is required."
            });
        }

        // -------------------------------------------------
        // Get the logged-in customer's Dialeaze number
        // -------------------------------------------------

        const phoneNumberResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/phone_numbers` +
                `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
                `&status=eq.assigned` +
                `&select=phone_number` +
                `&limit=1`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        Accept:
                            "application/json"
                    }
                }
            );

        const phoneNumberData =
            await phoneNumberResponse.json();

        if (
            !phoneNumberResponse.ok ||
            !Array.isArray(
                phoneNumberData
            ) ||
            !phoneNumberData.length
        ) {
            return res.status(404).json({
                success: false,
                error:
                    "Your Dialeaze phone number could not be found."
            });
        }

        const customerPhone =
            phoneNumberData[0].phone_number;

        // -------------------------------------------------
        // Mark inbound messages from this contact as read
        // -------------------------------------------------

        const updateUrl =
            `${SUPABASE_URL}/rest/v1/messages` +
            `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
            `&direction=eq.inbound` +
            `&from_number=eq.${encodeURIComponent(phone)}` +
            `&to_number=eq.${encodeURIComponent(customerPhone)}` +
            `&is_read=eq.false`;

        const updateResponse =
            await fetch(
                updateUrl,
                {
                    method: "PATCH",

                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        "Content-Type":
                            "application/json",

                        Prefer:
                            "return=representation"
                    },

                    body: JSON.stringify({
                        is_read: true,
                        updated_at:
                            new Date().toISOString()
                    })
                }
            );

        const updateData =
            await updateResponse.json();

        if (!updateResponse.ok) {

            console.error(
                "Mark messages read Supabase error:",
                updateData
            );

            return res.status(
                updateResponse.status
            ).json({
                success: false,
                error:
                    updateData?.message ||
                    "Unable to mark messages as read."
            });
        }

        return res.json({
            success: true,
            updated:
                Array.isArray(updateData)
                    ? updateData.length
                    : 0
        });

    } catch (error) {

        console.error(
            "Mark messages read error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                error?.message ||
                "Unable to mark messages as read."
        });
    }
});
// =========================================================
// GET MESSAGES - SUPABASE
// =========================================================
// =========================================================
// DIALEAZE CONTACTS API
// =========================================================

// ---------------------------------------------------------
// GET CONTACTS
// ---------------------------------------------------------

app.get("/api/contacts", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const userId = auth.user.id;

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/contacts` +
            `?user_id=eq.${encodeURIComponent(userId)}` +
            `&select=id,name,phone_number,email,company,notes,created_at,updated_at` +
            `&order=name.asc`,
            {
                method: "GET",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey:
                        SUPABASE_SECRET_KEY,
                    Accept:
                        "application/json"
                }
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Failed to load contacts:",
                data
            );

            return res.status(500).json({
                success: false,
                error: "Unable to load your contacts."
            });
        }

        return res.json({
            success: true,
            contacts:
                Array.isArray(data)
                    ? data
                    : []
        });

    } catch (error) {
        console.error(
            "âŒ Get contacts error:",
            error
        );

        return res.status(500).json({
            success: false,
            error: "Unable to load your contacts."
        });
    }
});


// ---------------------------------------------------------
// CREATE CONTACT
// ---------------------------------------------------------

app.post("/api/contacts", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const userId = auth.user.id;

        const name =
            String(req.body?.name || "").trim();

        const phoneNumber =
            String(
                req.body?.phone_number || ""
            ).trim();

        const email =
            String(
                req.body?.email || ""
            ).trim();

        const company =
            String(
                req.body?.company || ""
            ).trim();

        const notes =
            String(
                req.body?.notes || ""
            ).trim();

        if (!name) {
            return res.status(400).json({
                success: false,
                error: "Contact name is required."
            });
        }

        if (!phoneNumber) {
            return res.status(400).json({
                success: false,
                error:
                    "Contact phone number is required."
            });
        }

        if (name.length > 150) {
            return res.status(400).json({
                success: false,
                error:
                    "Contact name is too long."
            });
        }

        if (phoneNumber.length > 30) {
            return res.status(400).json({
                success: false,
                error:
                    "Phone number is too long."
            });
        }

        if (email.length > 255) {
            return res.status(400).json({
                success: false,
                error:
                    "Email address is too long."
            });
        }

        if (company.length > 150) {
            return res.status(400).json({
                success: false,
                error:
                    "Company name is too long."
            });
        }

        if (notes.length > 5000) {
            return res.status(400).json({
                success: false,
                error:
                    "Notes are too long."
            });
        }

        const contactRecord = {
            user_id: userId,
            name: name,
            phone_number: phoneNumber,
            email: email || null,
            company: company || null,
            notes: notes || null
        };

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/contacts`,
            {
                method: "POST",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey:
                        SUPABASE_SECRET_KEY,
                    "Content-Type":
                        "application/json",
                    Accept:
                        "application/json",
                    Prefer:
                        "return=representation"
                },
                body:
                    JSON.stringify(
                        contactRecord
                    )
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Failed to create contact:",
                data
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to create contact."
            });
        }

        return res.status(201).json({
            success: true,
            contact:
                Array.isArray(data)
                    ? data[0]
                    : data
        });

    } catch (error) {
        console.error(
            "âŒ Create contact error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to create contact."
        });
    }
});


// ---------------------------------------------------------
// UPDATE CONTACT
// ---------------------------------------------------------

app.patch("/api/contacts/:id", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const userId = auth.user.id;
        const contactId =
            String(req.params.id || "").trim();

        if (!contactId) {
            return res.status(400).json({
                success: false,
                error: "Contact ID is required."
            });
        }

        const updateData = {};

        if (
            Object.prototype.hasOwnProperty.call(
                req.body || {},
                "name"
            )
        ) {
            const name =
                String(
                    req.body.name || ""
                ).trim();

            if (!name) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Contact name cannot be empty."
                });
            }

            if (name.length > 150) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Contact name is too long."
                });
            }

            updateData.name = name;
        }

        if (
            Object.prototype.hasOwnProperty.call(
                req.body || {},
                "phone_number"
            )
        ) {
            const phoneNumber =
                String(
                    req.body.phone_number || ""
                ).trim();

            if (!phoneNumber) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Contact phone number cannot be empty."
                });
            }

            if (phoneNumber.length > 30) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Phone number is too long."
                });
            }

            updateData.phone_number =
                phoneNumber;
        }

        if (
            Object.prototype.hasOwnProperty.call(
                req.body || {},
                "email"
            )
        ) {
            const email =
                String(
                    req.body.email || ""
                ).trim();

            if (email.length > 255) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Email address is too long."
                });
            }

            updateData.email =
                email || null;
        }

        if (
            Object.prototype.hasOwnProperty.call(
                req.body || {},
                "company"
            )
        ) {
            const company =
                String(
                    req.body.company || ""
                ).trim();

            if (company.length > 150) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Company name is too long."
                });
            }

            updateData.company =
                company || null;
        }

        if (
            Object.prototype.hasOwnProperty.call(
                req.body || {},
                "notes"
            )
        ) {
            const notes =
                String(
                    req.body.notes || ""
                ).trim();

            if (notes.length > 5000) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Notes are too long."
                });
            }

            updateData.notes =
                notes || null;
        }

        if (
            Object.keys(updateData).length === 0
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "No contact changes were provided."
            });
        }

        updateData.updated_at =
            new Date().toISOString();

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/contacts` +
            `?id=eq.${encodeURIComponent(contactId)}` +
            `&user_id=eq.${encodeURIComponent(userId)}`,
            {
                method: "PATCH",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey:
                        SUPABASE_SECRET_KEY,
                    "Content-Type":
                        "application/json",
                    Accept:
                        "application/json",
                    Prefer:
                        "return=representation"
                },
                body:
                    JSON.stringify(updateData)
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Failed to update contact:",
                data
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to update contact."
            });
        }

        if (
            !Array.isArray(data) ||
            data.length === 0
        ) {
            return res.status(404).json({
                success: false,
                error:
                    "Contact not found."
            });
        }

        return res.json({
            success: true,
            contact: data[0]
        });

    } catch (error) {
        console.error(
            "âŒ Update contact error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to update contact."
        });
    }
});


// ---------------------------------------------------------
// DELETE CONTACT
// ---------------------------------------------------------

app.delete("/api/contacts/:id", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const userId = auth.user.id;

        const contactId =
            String(req.params.id || "").trim();

        if (!contactId) {
            return res.status(400).json({
                success: false,
                error:
                    "Contact ID is required."
            });
        }

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/contacts` +
            `?id=eq.${encodeURIComponent(contactId)}` +
            `&user_id=eq.${encodeURIComponent(userId)}`,
            {
                method: "DELETE",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey:
                        SUPABASE_SECRET_KEY,
                    Accept:
                        "application/json",
                    Prefer:
                        "return=representation"
                }
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Failed to delete contact:",
                data
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to delete contact."
            });
        }

        if (
            !Array.isArray(data) ||
            data.length === 0
        ) {
            return res.status(404).json({
                success: false,
                error:
                    "Contact not found."
            });
        }

        return res.json({
            success: true,
            message:
                "Contact deleted successfully."
        });

    } catch (error) {
        console.error(
            "âŒ Delete contact error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to delete contact."
        });
    }
});

app.get("/api/messages", async (req, res) => {
    try {

        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const phone =
            String(req.query.phone || "").trim();

        let url =
            `${SUPABASE_URL}/rest/v1/messages` +
            `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
            `&order=created_at.asc`;

        const response = await fetch(
            url,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );

        const data =
            await response.json();

        if (!response.ok) {

            console.error(
                "Get messages Supabase error:",
                data
            );

            return res.status(
                response.status
            ).json({
                success: false,
                error:
                    data?.message ||
                    "Unable to load messages."
            });
        }

        let userMessages =
            Array.isArray(data)
                ? data
                : [];

        if (phone) {

            userMessages =
                userMessages.filter(
                    message =>
                        message.from_number === phone ||
                        message.to_number === phone
                );

        }

        const formattedMessages =
            userMessages.map(
                message => ({
                    id:
                        message.id,

                    userId:
                        message.user_id,

                    providerMessageId:
                        message.provider_message_id,

                    from:
                        message.from_number,

                    to:
                        message.to_number,

                    text:
                        message.body,

                    direction:
                        message.direction,

                    status:
                        message.status,

                    createdAt:
    message.created_at,
updatedAt:
    message.updated_at,
isRead:
    message.is_read
                })
            );

        return res.json({
            success: true,
            messages: formattedMessages
        });

    } catch (error) {

        console.error(
            "Get messages error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to load messages."
        });

    }
});
// =========================================================
// BUSINESS SHARED INBOX
// =========================================================
//
// Returns messages from all active members of the current
// Business organization.
//
// IMPORTANT:
// - Business plan only
// - Organization membership required
// - Does NOT modify the existing /api/messages route
// - Does NOT create SignalWire users/subscribers
// - Read-only for the first Shared Inbox release
// =========================================================

app.get(
    "/api/shared-inbox",
    async (req, res) => {

        try {

            // -------------------------------------------------
            // AUTHENTICATE USER
            // -------------------------------------------------

            const access =
                await requireOrganizationMember(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error:
                        access.error
                });

            }


            const organizationId =
                access.organization.id;


            // -------------------------------------------------
            // GET CURRENT SUBSCRIPTION
            // -------------------------------------------------

            const subscription =
                await getUserSubscription(
                    access.user.id
                );


            // -------------------------------------------------
            // BUSINESS PLAN CHECK
            // -------------------------------------------------

            const isBusiness =
                subscriptionIsBusiness(
                    subscription
                ) &&
                subscriptionAllowsService(
                    subscription
                );


            if (!isBusiness) {

                return res.status(403).json({
                    success: false,
                    error:
                        "Shared Inbox is available on the Dialeaze Business plan."
                });

            }


            // -------------------------------------------------
            // ORGANIZATION STATUS CHECK
            // -------------------------------------------------

            if (
                String(
                    access.organization.status ||
                    ""
                ).toLowerCase() !== "active"
            ) {

                return res.status(403).json({
                    success: false,
                    error:
                        "Your Dialeaze organization is not active."
                });

            }


            // -------------------------------------------------
            // LOAD ACTIVE ORGANIZATION MEMBERS
            // -------------------------------------------------

            const membersResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members` +
                    `?organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}` +
                    `&status=eq.active` +
                    `&select=id,organization_id,user_id,email,role,status,joined_at,created_at,updated_at` +
                    `&order=created_at.asc`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );


            const membersData =
                await membersResponse.json();


            if (!membersResponse.ok) {

                console.error(
                    "Shared Inbox members lookup error:",
                    membersData
                );

                return res.status(
                    membersResponse.status
                ).json({
                    success: false,
                    error:
                        membersData?.message ||
                        "Unable to load organization members."
                });

            }


            const members =
                Array.isArray(
                    membersData
                )
                    ? membersData
                    : [];


            const memberUserIds =
                members
                    .map(
                        member =>
                            member.user_id
                    )
                    .filter(Boolean);


            // -------------------------------------------------
            // NO MEMBERS
            // -------------------------------------------------

            if (!memberUserIds.length) {

                return res.json({
                    success: true,

                    organization: {
                        id:
                            organizationId,

                        name:
                            access.organization.name,

                        plan:
                            access.organization.plan,

                        status:
                            access.organization.status
                    },

                    members: [],

                    messages: []
                });

            }


            // -------------------------------------------------
            // LOAD MESSAGES FOR ALL ACTIVE TEAM MEMBERS
            // -------------------------------------------------

            const userIdFilter =
                memberUserIds
                    .map(
                        id =>
                            `"${String(id).replace(
                                /"/g,
                                '\\"'
                            )}"`
                    )
                    .join(",");


            const messagesResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/messages` +
                    `?user_id=in.(${encodeURIComponent(
                        userIdFilter
                    )})` +
                    `&order=created_at.desc` +
                    `&limit=500`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );


            const messagesData =
                await messagesResponse.json();


            if (!messagesResponse.ok) {

                console.error(
                    "Shared Inbox messages lookup error:",
                    messagesData
                );

                return res.status(
                    messagesResponse.status
                ).json({
                    success: false,
                    error:
                        messagesData?.message ||
                        "Unable to load shared messages."
                });

            }


            const rawMessages =
                Array.isArray(
                    messagesData
                )
                    ? messagesData
                    : [];


            // -------------------------------------------------
            // LOAD MEMBER PROFILES
            // -------------------------------------------------

            const profilesResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/profiles` +
                    `?id=in.(${encodeURIComponent(
                        memberUserIds.join(",")
                    )})` +
                    `&select=id,full_name,phone_number`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );


            const profilesData =
                await profilesResponse.json();


            if (!profilesResponse.ok) {

                console.error(
                    "Shared Inbox profiles lookup error:",
                    profilesData
                );

            }


            const profiles =
                Array.isArray(
                    profilesData
                )
                    ? profilesData
                    : [];


            const profileMap =
                new Map(
                    profiles.map(
                        profile => [
                            String(profile.id),
                            profile
                        ]
                    )
                );


            // -------------------------------------------------
            // CREATE MEMBER MAP
            // -------------------------------------------------

            const memberMap =
                new Map(
                    members.map(
                        member => [

                            String(
                                member.user_id
                            ),

                            {
                                id:
                                    member.user_id,

                                email:
                                    member.email ||
                                    "",

                                role:
                                    member.role ||
                                    "member",

                                status:
                                    member.status ||
                                    "active",

                                name:
                                    profileMap.get(
                                        String(
                                            member.user_id
                                        )
                                    )?.full_name ||
                                    member.email ||
                                    "Team member",

                                phone:
                                    profileMap.get(
                                        String(
                                            member.user_id
                                        )
                                    )?.phone_number ||
                                    ""
                            }

                        ]
                    )
                );


            // -------------------------------------------------
            // FORMAT SHARED MESSAGES
            // -------------------------------------------------

            const formattedMessages =
                rawMessages.map(
                    message => {

                        const owner =
                            memberMap.get(
                                String(
                                    message.user_id
                                )
                            ) ||
                            {
                                id:
                                    message.user_id,

                                name:
                                    "Team member",

                                email:
                                    "",

                                role:
                                    "member",

                                status:
                                    "active",

                                phone:
                                    ""
                            };


                        const contactNumber =
                            message.direction ===
                            "inbound"

                                ? message.from_number

                                : message.to_number;


                        return {

                            id:
                                message.id,

                            userId:
                                message.user_id,

                            providerMessageId:
                                message.provider_message_id,

                            from:
                                message.from_number,

                            to:
                                message.to_number,

                            text:
                                message.body,

                            direction:
                                message.direction,

                            status:
                                message.status,

                            createdAt:
                                message.created_at,

                            updatedAt:
                                message.updated_at,

                            isRead:
                                message.is_read,

                            contactNumber:

                                contactNumber ||

                                message.from_number ||

                                message.to_number ||

                                "",

                            owner: {

                                id:
                                    owner.id,

                                name:
                                    owner.name,

                                email:
                                    owner.email,

                                role:
                                    owner.role,

                                phone:
                                    owner.phone

                            }

                        };

                    }
                );


            // -------------------------------------------------
            // FINAL RESPONSE
            // -------------------------------------------------

            return res.json({

                success: true,

                organization: {

                    id:
                        organizationId,

                    name:
                        access.organization.name,

                    plan:
                        access.organization.plan,

                    status:
                        access.organization.status

                },

                members:

                    Array.from(
                        memberMap.values()
                    ),

                messages:
                    formattedMessages

            });


        } catch (error) {

            console.error(
                "Shared Inbox GET error:",
                error
            );


            return res.status(500).json({

                success: false,

                error:
                    "Unable to load Shared Inbox."

            });

        }

    }
);

// =========================================================
// SHARED INBOX — MARK CONVERSATION AS READ
// =========================================================

app.post("/api/shared-inbox/read", async (req, res) => {
    try {

        const auth =
            await requireOrganizationMember(req);

        if (!auth.success) {
            return res.status(
                auth.status || 401
            ).json({
                success: false,
                error:
                    auth.error ||
                    "Authentication required."
            });
        }

        const phone =
            String(
                req.body?.phone ||
                ""
            ).trim();

        if (!phone) {
            return res.status(400).json({
                success: false,
                error:
                    "Customer phone number is required."
            });
        }

        const organization =
            auth.organization;

        if (!organization?.id) {
            return res.status(403).json({
                success: false,
                error:
                    "Organization could not be determined."
            });
        }

        // -------------------------------------------------
        // Get all active members of this organization
        // -------------------------------------------------

        const membersResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/organization_members` +
                `?organization_id=eq.${encodeURIComponent(organization.id)}` +
                `&status=eq.active` +
                `&select=user_id`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        Accept:
                            "application/json"
                    }
                }
            );

        const members =
            await membersResponse.json();

        if (
            !membersResponse.ok ||
            !Array.isArray(members)
        ) {
            console.error(
                "Shared Inbox read members error:",
                members
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to determine organization members."
            });
        }

        const memberIds =
            members
                .map(
                    member =>
                        member.user_id
                )
                .filter(Boolean);

        if (!memberIds.length) {
            return res.json({
                success: true,
                updated: 0
            });
        }

        // -------------------------------------------------
        // Mark inbound messages from this customer as read
        // across the entire organization.
        // -------------------------------------------------

        const userFilter =
            memberIds.join(",");

        const updateUrl =
            `${SUPABASE_URL}/rest/v1/messages` +
            `?user_id=in.(${encodeURIComponent(userFilter)})` +
            `&direction=eq.inbound` +
            `&from_number=eq.${encodeURIComponent(phone)}` +
            `&is_read=eq.false`;

        const updateResponse =
            await fetch(
                updateUrl,
                {
                    method: "PATCH",

                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey:
                            SUPABASE_SECRET_KEY,
                        "Content-Type":
                            "application/json",
                        Prefer:
                            "return=representation"
                    },

                    body:
                        JSON.stringify({
                            is_read: true
                        })
                }
            );

        const updatedMessages =
            await updateResponse.json();

        if (!updateResponse.ok) {

            console.error(
                "Shared Inbox mark-read error:",
                updatedMessages
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to mark conversation as read."
            });
        }

        return res.json({
            success: true,
            updated:
                Array.isArray(
                    updatedMessages
                )
                    ? updatedMessages.length
                    : 0
        });

    } catch (error) {

        console.error(
            "Shared Inbox mark-read exception:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                error?.message ||
                "Unable to mark conversation as read."
        });
    }
});
// =========================================================
// CALL USAGE LIFECYCLE HELPERS
// =========================================================

async function updateCallUsageByProviderId(
    providerCallId,
    updates
) {
    if (!providerCallId) {
        return;
    }

    try {
        const query =
            `${SUPABASE_URL}/rest/v1/customer_call_usage` +
            `?provider_call_id=eq.${encodeURIComponent(providerCallId)}`;

        const response = await fetch(query, {
            method: "PATCH",
            headers: {
                Authorization:
                    `Bearer ${SUPABASE_SECRET_KEY}`,

                apikey:
                    SUPABASE_SECRET_KEY,

                "Content-Type":
                    "application/json",

                Prefer:
                    "return=representation"
            },
            body: JSON.stringify(updates)
        });

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Failed to update call usage:",
                data
            );
            return;
        }

        console.log(
            "âœ… Call usage updated:",
            data
        );

    } catch (error) {
        console.error(
            "âŒ Call usage update error:",
            error
        );
    }
}

// =========================================================
// CUSTOMER CALL CONTROLS
// =========================================================

app.get("/api/call-controls", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/customer_call_controls` +
            `?user_id=eq.${encodeURIComponent(auth.user.id)}` +
            `&select=*`,
            {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${auth.token}`,
                    apikey: SUPABASE_PUBLISHABLE_KEY
                }
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "Customer call controls fetch error:",
                data
            );

            return res.status(response.status).json({
                success: false,
                error:
                    data?.message ||
                    "Unable to load call controls."
            });
        }

        // If the customer does not have a control record yet,
        // return a safe default response.
        if (!Array.isArray(data) || data.length === 0) {
            return res.json({
                success: true,
                allowed: false,
                status: "missing",
                error:
                    "Call controls have not been configured for this customer."
            });
        }

        const controls = data[0];

        const allowed =
            controls.status === "active";

        return res.json({
            success: true,
            allowed,
            controls: {
                status: controls.status,
                riskScore: controls.risk_score,
                hourlyCallLimit: controls.hourly_call_limit,
                dailyCallLimit: controls.daily_call_limit,
                dailyMinuteLimit: controls.daily_minute_limit,
                monthlyMinuteLimit: controls.monthly_minute_limit,
                callsToday: controls.calls_today,
                callsThisHour: controls.calls_this_hour,
                minutesToday: Number(controls.minutes_today) || 0,
                minutesThisMonth:
                    Number(controls.minutes_this_month) || 0,
                lastCallAt: controls.last_call_at,
                suspensionReason:
                    controls.suspension_reason || null
            }
        });

    } catch (error) {
        console.error(
            "Call controls error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to check customer call controls."
        });
    }
});

// =========================================================
// OUTBOUND CALL AUTHORIZATION
// ATOMIC SERVER-SIDE CALL LIMIT ENFORCEMENT
// =========================================================

app.post("/api/outbound-call/authorize", async (req, res) => {

    try {

        // -------------------------------------------------
        // AUTHENTICATE CUSTOMER
        // -------------------------------------------------

        const auth = await authenticateRequest(req);

        if (!auth.success) {

            return res.status(auth.status).json({
                success: false,
                allowed: false,
                error: auth.error
            });

        }


        const userId = auth.user.id;

        const {
            destinationNumber,
            callerNumber
        } = req.body;


        // -------------------------------------------------
        // BASIC INPUT VALIDATION
        // -------------------------------------------------

        if (!destinationNumber) {

            return res.status(400).json({
                success: false,
                allowed: false,
                error: "Destination phone number is required."
            });

        }


        if (!callerNumber) {

            return res.status(400).json({
                success: false,
                allowed: false,
                error: "Caller phone number is required."
            });

        }


        // -------------------------------------------------
        // BASIC E.164 VALIDATION
        // Example:
        // +14155551234
        // -------------------------------------------------

        const e164Pattern =
            /^\+[1-9]\d{7,14}$/;


        if (!e164Pattern.test(destinationNumber)) {

            return res.status(400).json({
                success: false,
                allowed: false,
                error:
                    "Please enter a valid phone number in international format."
            });

        }


        if (!e164Pattern.test(callerNumber)) {

            return res.status(400).json({
                success: false,
                allowed: false,
                error:
                    "Invalid caller phone number."
            });

        }


        // -------------------------------------------------
        // CALL SUPABASE ATOMIC AUTHORIZATION FUNCTION
        // -------------------------------------------------

        console.log(
            "ðŸ” Requesting atomic outbound authorization:",
            {
                userId,
                destinationNumber
            }
        );


        const rpcResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/rpc/authorize_outbound_call`,
            {
                method: "POST",

                headers: {
                    Authorization:
                        `Bearer ${auth.token}`,

                    apikey:
                        SUPABASE_PUBLISHABLE_KEY,

                    "Content-Type":
                        "application/json"
                },

                body: JSON.stringify({
                    p_user_id:
                        userId,

                    p_destination_number:
                        destinationNumber,

                    p_caller_number:
                        callerNumber
                })
            }
        );


        const authorizationData =
            await rpcResponse.json();


        console.log(
            "ðŸ” Supabase outbound authorization:",
            authorizationData
        );


        // -------------------------------------------------
        // SUPABASE/RPC ERROR
        // -------------------------------------------------

        if (!rpcResponse.ok) {

            console.error(
                "âŒ Outbound authorization RPC error:",
                authorizationData
            );


            return res.status(500).json({
                success: false,
                allowed: false,
                error:
                    "Unable to authorize this call."
            });

        }


        // -------------------------------------------------
        // CALL BLOCKED
        // -------------------------------------------------

        if (
            !authorizationData.success ||
            !authorizationData.allowed
        ) {

            console.warn(
                "ðŸš« OUTBOUND CALL BLOCKED:",
                {
                    userId,
                    reason:
                        authorizationData.reason,
                    error:
                        authorizationData.error
                }
            );


            return res.status(
                authorizationData.reason === "account_status"
                    ? 403
                    : 429
            ).json({

                success: true,

                allowed: false,

                reason:
                    authorizationData.reason,

                status:
                    authorizationData.status || null,

                error:
                    authorizationData.error ||
                    "Calling is currently unavailable."
            });

        }


        // -------------------------------------------------
        // AUTHORIZATION PASSED
        // -------------------------------------------------

        console.log(
            "âœ… OUTBOUND CALL AUTHORIZED:",
            {
                userId,
                usageId:
                    authorizationData.usage_id,
                callsThisHour:
                    authorizationData.calls_this_hour,
                callsToday:
                    authorizationData.calls_today
            }
        );


        return res.json({

            success: true,

            allowed: true,

            usageId:
                authorizationData.usage_id,

            controls: {

                callsThisHour:
                    authorizationData.calls_this_hour,

                callsToday:
                    authorizationData.calls_today,

                minutesToday:
                    Number(
                        authorizationData.minutes_today
                    ) || 0,

                minutesThisMonth:
                    Number(
                        authorizationData.minutes_this_month
                    ) || 0

            }

        });


    } catch (error) {

        console.error(
            "âŒ Outbound call authorization error:",
            error
        );


        return res.status(500).json({

            success: false,

            allowed: false,

            error:
                "Unable to authorize this call."

        });

    }

});


// =========================================================
// LINK OUTBOUND USAGE TO PROVIDER CALL
// =========================================================

app.post("/api/outbound-call/link", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const userId = auth.user.id;
        const { usageId, providerCallId } = req.body;

        if (!usageId || !providerCallId) {
            return res.status(400).json({
                success: false,
                error: "usageId and providerCallId are required."
            });
        }

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/customer_call_usage` +
            `?id=eq.${encodeURIComponent(usageId)}` +
            `&user_id=eq.${encodeURIComponent(userId)}`,
            {
                method: "PATCH",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    "Content-Type":
                        "application/json",

                    Prefer:
                        "return=representation"
                },
                body: JSON.stringify({
                    provider_call_id: providerCallId
                })
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Failed to link provider call:",
                data
            );

            return res.status(500).json({
                success: false,
                error: "Unable to link provider call."
            });
        }

        console.log(
            "âœ… Provider call linked to usage:",
            {
                userId,
                usageId,
                providerCallId
            }
        );

        return res.json({
            success: true,
            usageId,
            providerCallId
        });

    } catch (error) {
        console.error(
            "âŒ Provider call link error:",
            error
        );

        return res.status(500).json({
            success: false,
            error: "Unable to link provider call."
        });
    }
});



// =========================================================
// SIGNALWIRE HOLD MUSIC CONTROL
// =========================================================

app.post(
    "/api/signalwire/hold-music",
    async (req, res) => {

        try {

            const user =
                await authenticateRequest(req);

            if (!user) {

                return res.status(401).json({
                    success: false,
                    error:
                        "Unauthorized."
                });

            }

            const {
                callId,
                action
            } =
                req.body || {};

            if (!callId) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Missing SignalWire PSTN call ID."
                });

            }

            if (
                action !== "start" &&
                action !== "stop"
            ) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Invalid hold music action."
                });

            }

            if (
                !SIGNALWIRE_SPACE_NAME ||
                !SIGNALWIRE_PROJECT_ID ||
                !SIGNALWIRE_API_TOKEN
            ) {

                return res.status(500).json({
                    success: false,
                    error:
                        "SignalWire configuration is incomplete."
                });

            }

            const basicAuth =
                Buffer
                    .from(
                        `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
                    )
                    .toString("base64");

            const controlId =
                `dialeaze-hold-music-${callId}`;

            let requestBody;

            if (action === "start") {

                requestBody = {

                    command:
                        "calling.play",

                    id:
                        callId,

                    params: {

                        control_id:
                            controlId,

                        play: [
    {
        type: "audio",

        params: {
            url:
                "https://cdn.signalwire.com/swml/audio.mp3"
        }
    }
],

status_url:
    "https://dialeaze.onrender.com/api/signalwire/hold-music-status"

                    }

                };

            } else {

                requestBody = {

                    command:
                        "calling.play.stop",

                    id:
                        callId,

                    params: {

                        control_id:
                            controlId

                    }

                };

            }

            console.log(
                action === "start"
                    ? "🎵 Starting hold music:"
                    : "🛑 Stopping hold music:",
                {
                    callId,
                    controlId,
                    requestBody
                }
            );

            const response =
                await fetch(
                    `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/calling/calls`,
                    {

                        method:
                            "POST",

                        headers: {

                            Authorization:
                                `Basic ${basicAuth}`,

                            "Content-Type":
                                "application/json",

                            Accept:
                                "application/json"

                        },

                        body:
                            JSON.stringify(
                                requestBody
                            )

                    }
                );

            const responseText =
                await response.text();

            let responseData;

            try {

                responseData =
                    responseText
                        ? JSON.parse(
                            responseText
                        )
                        : null;

            } catch {

                responseData =
                    responseText;

            }

            if (!response.ok) {

                console.error(
                    "❌ SignalWire hold music error:",
                    response.status,
                    responseData
                );

                return res
                    .status(
                        response.status
                    )
                    .json({

                        success:
                            false,

                        error:
                            "SignalWire could not control hold music.",

                        signalwireStatus:
                            response.status,

                        details:
                            responseData

                    });

            }

            console.log(
                action === "start"
                    ? "🎵 Hold music command ACCEPTED by SignalWire."
                    : "🛑 Hold music STOP command ACCEPTED by SignalWire.",
                responseData
            );

            return res.json({

                success:
                    true,

                action,

                callId,

                controlId,

                signalwire:
                    responseData

            });

        } catch (error) {

            console.error(
                "❌ Hold music control error:",
                error
            );

            return res.status(500).json({

                success:
                    false,

                error:
                    error.message ||
                    "Unable to control hold music."

            });

        }

    }
);
app.post(
    "/api/signalwire/hold-music-status",
    async (req, res) => {

        console.log(
            "🎵🎵🎵 HOLD MUSIC STATUS CALLBACK:",
            JSON.stringify(
                req.body,
                null,
                2
            )
        );

        return res.sendStatus(200);
    }
);

// =========================================================
// SIGNALWIRE VOICEMAIL RECORDING CALLBACK
// =========================================================

app.post("/api/signalwire/voicemail-recording-callback", async (req, res) => {
    try {
        console.log(
            "📞 SIGNALWIRE VOICEMAIL RECORDING CALLBACK:",
            JSON.stringify(req.body, null, 2)
        );

        const params = req.body?.params || {};

        const directResult =
            req.body?.source === "swml_record_result";

        const candidateCallIds = [
            params.call_id,
            params.parent_call_id,
            params.parent?.call_id,
            req.body?.call?.call_id,
            req.body?.call_id
        ]
            .filter(Boolean)
            .map((value) => String(value).trim())
            .filter(Boolean);

        const callIds = [...new Set(candidateCallIds)];

        let state = directResult
            ? (
                String(req.body?.record_result || "").toLowerCase() ===
                "success"
                    ? "finished"
                    : "error"
            )
            : String(params.state || "").toLowerCase();

        const recordingUrl =
            directResult
                ? (
                    req.body?.recording_url ||
                    null
                )
                : (
                    params.url ||
                    null
                );

        const recordingId =
            params.recording_id ||
            null;

        const duration =
            Number.isFinite(Number(params.duration))
                ? Number(params.duration)
                : null;

        console.log(
            "📞 Voicemail callback candidate call IDs:",
            callIds
        );

        console.log(
            "📞 Voicemail callback state:",
            state,
            "URL:",
            recordingUrl,
            "Recording ID:",
            recordingId,
            "Duration:",
            duration
        );

        if (!callIds.length) {
            console.error(
                "❌ Voicemail callback did not contain a usable call ID."
            );

            return res.sendStatus(200);
        }

        if (
            state !== "finished" &&
            state !== "no_input" &&
            state !== "error"
        ) {
            console.log(
                "ℹ️ Voicemail callback is non-terminal:",
                state
            );

            return res.sendStatus(200);
        }

        let matched = false;

        for (const callId of callIds) {
            const encodedCallId = encodeURIComponent(callId);

            const lookupResponse = await fetch(
                `${SUPABASE_URL}/rest/v1/voicemails?provider_call_id=eq.${encodedCallId}&select=id,status,provider_call_id`,
                {
                    headers: {
    apikey: SUPABASE_SECRET_KEY,
    Authorization:
        `Bearer ${SUPABASE_SECRET_KEY}`
}
                }
            );

            const lookupData = await lookupResponse.json();

            if (!lookupResponse.ok) {
                console.error(
                    "❌ Voicemail lookup failed:",
                    lookupResponse.status,
                    lookupData
                );

                continue;
            }

            if (!Array.isArray(lookupData) || lookupData.length === 0) {
                console.warn(
                    "⚠️ No voicemail matched callback call ID:",
                    callId
                );

                continue;
            }

            const status =
                state === "error"
                    ? "failed"
                    : (
                        state === "no_input" ||
                        (!recordingUrl && directResult)
                            ? "no_input"
                            : "completed"
                    );

            const updateBody = {
                status,
                recording_id: recordingId,
                recording_url: recordingUrl,
                duration_seconds: duration,
                updated_at: new Date().toISOString()
            };

            const updateResponse = await fetch(
                `${SUPABASE_URL}/rest/v1/voicemails?provider_call_id=eq.${encodedCallId}`,
                {
                    method: "PATCH",

                    headers: {
    apikey: SUPABASE_SECRET_KEY,
    Authorization:
        `Bearer ${SUPABASE_SECRET_KEY}`,
    "Content-Type": "application/json",
    Prefer: "return=representation"
},

                    body: JSON.stringify(updateBody)
                }
            );

            const updateData = await updateResponse.json();

            if (!updateResponse.ok) {
                console.error(
                    "❌ Voicemail update failed:",
                    updateResponse.status,
                    updateData
                );

                continue;
            }

            if (!Array.isArray(updateData) || updateData.length === 0) {
                console.error(
                    "❌ Voicemail PATCH succeeded but updated zero rows for call ID:",
                    callId
                );

                continue;
            }

            matched = true;

            console.log(
                "✅ Voicemail updated successfully:",
                JSON.stringify(updateData, null, 2)
            );

            break;
        }

        if (!matched) {
            console.error(
                "❌ No voicemail row could be matched to callback."
            );
        }

        return res.sendStatus(200);
    } catch (error) {
        console.error(
            "❌ Voicemail recording callback error:",
            error
        );

        return res.sendStatus(200);
    }
});
// =========================================================
// UPLOAD BROWSER CALL RECORDING (stored in Cloudflare R2)
// Body: raw audio. Call details are sent as headers.
// =========================================================

app.post(
    "/api/browser-recordings/upload",
    express.raw({
        type: () => true,
        limit: "100mb"
    }),
    async (req, res) => {
        let filePath = null;

        try {
            const auth = await authenticateRequest(req);

            if (!auth.success) {
                return res.status(auth.status).json({
                    success: false,
                    error: auth.error
                });
            }

            if (!r2Recordings.r2Configured) {
                return res.status(500).json({
                    success: false,
                    error: "Recording storage is not configured on the server."
                });
            }

            const audio = req.body;

            if (!Buffer.isBuffer(audio) || audio.length === 0) {
                return res.status(400).json({
                    success: false,
                    error: "Recording file is empty."
                });
            }

            const userId = auth.user.id;

            const mimeType =
                String(req.get("content-type") || "audio/webm")
                    .slice(0, 100);

            const readHeader = name => {
                const value = req.get(name);
                return value
                    ? decodeURIComponent(value).slice(0, 200)
                    : null;
            };

            const duration = Math.max(
                0,
                Math.floor(Number(req.get("x-recording-duration")) || 0)
            );

            const key =
                r2Recordings.buildRecordingKey(userId, mimeType);

            filePath =
                await r2Recordings.uploadRecordingToR2(
                    key,
                    audio,
                    mimeType
                );

            const insertResponse = await fetch(
                `${SUPABASE_URL}/rest/v1/browser_call_recordings`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey: SUPABASE_SECRET_KEY,
                        "Content-Type": "application/json",
                        Prefer: "return=representation"
                    },
                    body: JSON.stringify({
                        user_id: userId,
                        call_id: readHeader("x-call-id"),
                        phone_number: readHeader("x-phone-number"),
                        direction:
                            readHeader("x-call-direction") || "Outbound",
                        duration,
                        file_path: filePath,
                        file_size: audio.length,
                        mime_type: mimeType
                    })
                }
            );

            const insertData = await insertResponse.json();

            if (!insertResponse.ok) {
                // Do not leave an orphaned file in R2.
                await r2Recordings
                    .deleteRecordingFromR2(filePath)
                    .catch(() => {});

                console.error(
                    "❌ Browser recording row insert failed:",
                    insertData
                );

                return res.status(500).json({
                    success: false,
                    error: "Unable to save call recording."
                });
            }

            const recordingRow =
                Array.isArray(insertData) ? insertData[0] : insertData;

            console.log("☁️ CALL RECORDING SAVED TO R2:", {
                id: recordingRow?.id,
                userId,
                size: audio.length
            });

            return res.json({
                success: true,
                recording: recordingRow
            });

        } catch (error) {
            console.error(
                "❌ Browser recording upload error:",
                error
            );

            if (filePath) {
                await r2Recordings
                    .deleteRecordingFromR2(filePath)
                    .catch(() => {});
            }

            return res.status(500).json({
                success: false,
                error: "Unable to save call recording."
            });
        }
    }
);


app.get("/api/call-recordings", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const userId = auth.user.id;

        // =========================================================
        // LOAD OLD SIGNALWIRE RECORDINGS
        // =========================================================

        const recordingsResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/call_recordings` +
            `?user_id=eq.${encodeURIComponent(userId)}` +
            `&order=created_at.desc`,
            {
                method: "GET",
                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey:
                        SUPABASE_SECRET_KEY,
                    Accept:
                        "application/json"
                }
            }
        );

        const recordingsData =
            await recordingsResponse.json();

        if (!recordingsResponse.ok) {
            console.error(
                "❌ Call recordings fetch error:",
                recordingsData
            );

            return res.status(
                recordingsResponse.status
            ).json({
                success: false,
                error:
                    recordingsData?.message ||
                    recordingsData?.error ||
                    "Unable to load call recordings."
            });
        }

        const oldRecordings =
            Array.isArray(recordingsData)
                ? recordingsData
                : [];


        // =========================================================
        // LOAD CALL USAGE NUMBERS FOR OLD RECORDINGS
        // =========================================================

        const usageIds = [
            ...new Set(
                oldRecordings
                    .map(recording =>
                        recording?.usage_id
                    )
                    .filter(Boolean)
            )
        ];

        let usageRows = [];

        if (usageIds.length) {

            const usageFilter =
                usageIds
                    .map(id =>
                        `"${String(id).replace(
                            /"/g,
                            '\\"'
                        )}"`
                    )
                    .join(",");

            const usageResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/customer_call_usage` +
                    `?id=in.(${encodeURIComponent(
                        usageFilter
                    )})` +
                    `&user_id=eq.${encodeURIComponent(
                        userId
                    )}` +
                    `&select=id,caller_number,destination_number,duration_seconds`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );

            const usageData =
                await usageResponse.json();

            if (!usageResponse.ok) {

                console.error(
                    "❌ Call usage lookup for recordings failed:",
                    usageData
                );

            } else if (
                Array.isArray(usageData)
            ) {

                usageRows =
                    usageData;

            }
        }


        const usageMap =
            new Map(
                usageRows.map(usage => [
                    String(usage.id),
                    usage
                ])
            );


        // =========================================================
        // ENRICH OLD SIGNALWIRE RECORDINGS
        // =========================================================

        const enrichedOldRecordings =
            oldRecordings.map(recording => {

                const usage =
                    usageMap.get(
                        String(
                            recording.usage_id
                        )
                    );

                return {
                    ...recording,

                    source:
                        "signalwire",

                    caller_number:
                        usage?.caller_number ||
                        recording.caller_number ||
                        null,

                    dialed_number:
                        usage?.destination_number ||
                        recording.dialed_number ||
                        null
                };

            });


        // =========================================================
        // LOAD NEW BROWSER RECORDINGS
        // =========================================================

        const browserResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/browser_call_recordings` +
                `?user_id=eq.${encodeURIComponent(userId)}` +
                `&order=created_at.desc`,
                {
                    method: "GET",
                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,

                        apikey:
                            SUPABASE_SECRET_KEY,

                        Accept:
                            "application/json"
                    }
                }
            );

        const browserData =
            await browserResponse.json();

        if (!browserResponse.ok) {

            console.error(
                "❌ Browser recordings fetch error:",
                browserData
            );

            return res.status(
                browserResponse.status
            ).json({
                success: false,
                error:
                    browserData?.message ||
                    browserData?.error ||
                    "Unable to load browser recordings."
            });

        }


        const browserRecordings =
            Array.isArray(browserData)
                ? browserData
                : [];


        // =========================================================
        // CREATE SIGNED URLS FOR BROWSER RECORDINGS
        // =========================================================

        const enrichedBrowserRecordings =
            await Promise.all(
                browserRecordings.map(
                    async recording => {

                        let recordingUrl =
                            null;

                        if (
                            r2Recordings.isR2Path(
                                recording.file_path
                            )
                        ) {

                            try {

                                recordingUrl =
                                    await r2Recordings.getR2PlaybackUrl(
                                        recording.file_path
                                    );

                            } catch (signError) {

                                console.error(
                                    "❌ R2 recording signed URL error:",
                                    signError
                                );

                            }

                        } else if (
                            recording.file_path
                        ) {

                            try {

                                const signResponse =
                                    await fetch(
                                        `${SUPABASE_URL}/storage/v1/object/sign/call-recordings`,
                                        {
                                            method:
                                                "POST",

                                            headers: {
                                                Authorization:
                                                    `Bearer ${SUPABASE_SECRET_KEY}`,

                                                apikey:
                                                    SUPABASE_SECRET_KEY,

                                                "Content-Type":
                                                    "application/json"
                                            },

                                            body:
                                                JSON.stringify({
                                                    expiresIn:
                                                        3600,

                                                    paths: [
                                                        recording.file_path
                                                    ]
                                                })
                                        }
                                    );

                                const signData =
                                    await signResponse.json();

                               if (
    signResponse.ok &&
    Array.isArray(signData) &&
    signData[0]?.signedURL
) {

    recordingUrl =
        `${SUPABASE_URL}/storage/v1${signData[0].signedURL}`;

} else {

                                    console.error(
                                        "❌ Browser recording signed URL failed:",
                                        signData
                                    );

                                }

                            } catch (signError) {

                                console.error(
                                    "❌ Browser recording signed URL error:",
                                    signError
                                );

                            }

                        }


                        const direction =
                            String(
                                recording.direction ||
                                ""
                            ).toLowerCase();


                        return {

                            id:
                                recording.id,

                            user_id:
                                recording.user_id,

                            call_id:
                                recording.call_id ||
                                null,

                            provider_call_id:
                                recording.call_id ||
                                null,

                            recording_id:
                                recording.id,

                            recording_url:
                                recordingUrl,

                            duration_seconds:
                                Number(
                                    recording.duration || 0
                                ),

                            status:
                                "completed",

                            created_at:
                                recording.created_at,

                            updated_at:
                                recording.created_at,

                            source:
                                "browser",

                            direction:
                                direction,

                            caller_number:
                                direction === "inbound"
                                    ? (
                                        recording.phone_number ||
                                        null
                                    )
                                    : null,

                            dialed_number:
                                direction === "outbound"
                                    ? (
                                        recording.phone_number ||
                                        null
                                    )
                                    : null,

                            phone_number:
                                recording.phone_number ||
                                null,

                            file_path:
                                recording.file_path ||
                                null,

                            file_size:
                                Number(
                                    recording.file_size || 0
                                ),

                            mime_type:
                                recording.mime_type ||
                                null

                        };

                    }
                )
            );


        // =========================================================
        // COMBINE OLD + NEW RECORDINGS
        // =========================================================

        const allRecordings = [
            ...enrichedOldRecordings,
            ...enrichedBrowserRecordings
        ];


        // Newest first
        allRecordings.sort(
            (a, b) =>
                new Date(
                    b.created_at || 0
                ) -
                new Date(
                    a.created_at || 0
                )
        );


        return res.json({
            success: true,
            recordings:
                allRecordings
        });


    } catch (error) {

        console.error(
            "❌ Call recordings GET error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to load call recordings."
        });

    }
});


app.post("/api/outbound-call/update", async (req, res) => {
    try {
        const auth = await authenticateRequest(req);

        if (!auth.success) {
            return res.status(auth.status).json({
                success: false,
                error: auth.error
            });
        }

        const userId = auth.user.id;

        const {
            usageId,
            callStatus,
            answered,
            answeredAt,
            endedAt,
            durationSeconds
        } = req.body;

        if (!usageId) {
            return res.status(400).json({
                success: false,
                error: "usageId is required."
            });
        }

        const allowedStatuses = [
            "started",
            "ringing",
            "answered",
            "completed",
            "failed",
            "rejected",
            "cancelled"
        ];

        if (
            callStatus &&
            !allowedStatuses.includes(callStatus)
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid call status."
            });
        }

        const updateData = {};

        if (callStatus) {
            updateData.call_status = callStatus;
        }

        if (typeof answered === "boolean") {
            updateData.answered = answered;
        }

        if (answeredAt) {
            updateData.answered_at = answeredAt;
        }

        if (endedAt) {
            updateData.ended_at = endedAt;
        }

        if (
            durationSeconds !== undefined &&
            durationSeconds !== null
        ) {
            const parsedDuration =
                Number(durationSeconds);

            if (
                !Number.isFinite(parsedDuration) ||
                parsedDuration < 0
            ) {
                return res.status(400).json({
                    success: false,
                    error: "Invalid durationSeconds."
                });
            }

            updateData.duration_seconds =
                Math.floor(parsedDuration);
        }


        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/customer_call_usage` +
            `?id=eq.${encodeURIComponent(usageId)}` +
            `&user_id=eq.${encodeURIComponent(userId)}`,
            {
                method: "PATCH",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    "Content-Type":
                        "application/json",

                    Prefer:
                        "return=representation"
                },

                body:
                    JSON.stringify(updateData)
            }
        );

        const data =
            await response.json();

        if (!response.ok) {
            console.error(
                "âŒ Failed to update outbound call usage:",
                data
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to update call usage."
            });
        }

        return res.json({
            success: true,
            usageId,
            updated: data
        });

    } catch (error) {

        console.error(
            "âŒ Outbound call lifecycle update error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to update call lifecycle."
        });
    }
});


// =========================================================
// SIGNALWIRE OUTBOUND SWML
// =========================================================

app.post("/api/signalwire/outbound-swml", async (req, res) => {

    try {

        console.log(
            "📞 SIGNALWIRE OUTBOUND SWML RECEIVED"
        );

        console.log(
            "SWML outbound request:",
            JSON.stringify(req.body, null, 2)
        );


        const userVariables =
            req.body?.vars?.userVariables ||
            req.body?.vars?.user_variables ||
            req.body?.user_variables ||
            req.body?.userVariables ||
            req.body?.params?.user_variables ||
            req.body?.params?.userVariables ||
            {};


        const destination =
            userVariables.destination ||
            userVariables.destinationNumber ||
            null;


        const usageId =
            userVariables.usageId ||
            userVariables.usage_id ||
            null;


        // ---------------------------------------------------------
        // BASIC VALIDATION
        // ---------------------------------------------------------

        if (!destination) {

            console.error(
                "❌ OUTBOUND SWML: No destination received."
            );

            return res.status(400).json({
                success: false,
                error:
                    "No outbound destination was provided."
            });

        }


        if (!usageId) {

            console.error(
                "❌ OUTBOUND SWML: No usage ID received."
            );

            return res.status(400).json({
                success: false,
                error:
                    "No authorized call usage ID was provided."
            });

        }


        // ---------------------------------------------------------
        // FIND THE CUSTOMER WHO OWNS THIS AUTHORIZED CALL
        //
        // IMPORTANT:
        // We do NOT use SIGNALWIRE_PHONE_NUMBER here.
        // We do NOT trust a global/default caller ID.
        // ---------------------------------------------------------

        const usageResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/customer_call_usage` +
            `?id=eq.${encodeURIComponent(usageId)}` +
            `&select=user_id` +
            `&limit=1`,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );


        const usageData =
            await usageResponse.json();


        if (
            !usageResponse.ok ||
            !Array.isArray(usageData) ||
            !usageData.length ||
            !usageData[0]?.user_id
        ) {

            console.error(
                "❌ OUTBOUND SWML: Authorized usage record not found:",
                {
                    usageId,
                    usageData
                }
            );

            return res.status(403).json({
                success: false,
                error:
                    "The authorized customer call could not be verified."
            });

        }


        const customerUserId =
            usageData[0].user_id;


        // ---------------------------------------------------------
        // LOAD THAT CUSTOMER'S Dialeaze PROFILE
        // ---------------------------------------------------------

        const profileResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/profiles` +
            `?id=eq.${encodeURIComponent(customerUserId)}` +
            `&select=id,phone_number` +
            `&limit=1`,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );


        const profileData =
            await profileResponse.json();


        let callerNumber = "";


        if (
            profileResponse.ok &&
            Array.isArray(profileData) &&
            profileData.length
        ) {

            callerNumber = "";

        }


        // ---------------------------------------------------------
        // FALLBACK:
        // If the profile does not contain the number,
        // look for the customer's assigned Dialeaze number.
        // ---------------------------------------------------------

        if (!callerNumber) {

            const assignedPhoneResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/phone_numbers` +
                    `?user_id=eq.${encodeURIComponent(customerUserId)}` +
                    `&status=eq.assigned` +
                    `&select=phone_number` +
                    `&limit=1`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );


            const assignedPhoneData =
                await assignedPhoneResponse.json();


            if (
                assignedPhoneResponse.ok &&
                Array.isArray(assignedPhoneData) &&
                assignedPhoneData.length
            ) {

                callerNumber =
                    assignedPhoneData[0]?.phone_number ||
                    "";

            }

        }


        // ---------------------------------------------------------
        // NEVER FALL BACK TO THE GLOBAL SIGNALWIRE NUMBER
        // ---------------------------------------------------------

        if (!callerNumber) {

            console.error(
                "❌ OUTBOUND SWML: Customer has no assigned caller ID:",
                {
                    customerUserId,
                    usageId
                }
            );

            return res.status(403).json({
                success: false,
                error:
                    "This customer does not have an assigned Dialeaze phone number."
            });

        }


        // ---------------------------------------------------------
        // E.164 VALIDATION
        // ---------------------------------------------------------

        const e164Pattern =
            /^\+[1-9]\d{7,14}$/;


        if (!e164Pattern.test(callerNumber)) {

            console.error(
                "❌ OUTBOUND SWML: Invalid customer caller ID:",
                {
                    customerUserId,
                    callerNumber
                }
            );

            return res.status(403).json({
                success: false,
                error:
                    "The customer's assigned phone number is invalid."
            });

        }


        console.log(
            "✅ OUTBOUND SWML CUSTOMER VERIFIED:",
            {
                customerUserId,
                usageId
            }
        );


        console.log(
            "📞 OUTBOUND SWML DESTINATION:",
            destination
        );


        console.log(
            "📞 OUTBOUND SWML CALLER ID:",
            callerNumber
        );


        // ---------------------------------------------------------
        // CREATE SIGNALWIRE OUTBOUND CALL
        // ---------------------------------------------------------

        return res.json({

    version: "1.0.0",

    sections: {

        main: [

    // Answer the browser (WebRTC) leg with G.711 only, so SignalWire
    // does not transcode OPUS 48kHz (billed as "Audio (OPUS 48kHz)").
    {
        answer: {
            codecs: "PCMU,PCMA"
        }
    },

    {

        connect: {

            codecs:
                "PCMU,PCMA",

            from:
                callerNumber,

            to:
                destination,

            answer_on_bridge:
                false,

            timeout:
                30,

           

result: {
    case: {
        failed: [
            {
                play: {
                    url:
                        "say: The number you called is unavailable or could not be reached. Please try again later."
                }
            },
            {
                hangup: {}
            }
        ]
    }
},

call_state_events: [
                "created",
                "ringing",
                "answered",
                "ended"
            ],

            call_state_url:
                "https://dialeaze.onrender.com/api/signalwire/outbound-call-state",

            status_url:
                "https://dialeaze.onrender.com/api/signalwire/outbound-connect-status"

        }

    },

    {

        hangup: {}

    }

]

    }

});

    }

    catch (error) {

        console.error(
            "❌ SignalWire outbound SWML error:",
            error
        );

        return res.status(500).json({
            success: false,
            error:
                "Unable to create the outbound call."
        });

    }

});

/// =========================================================
// SIGNALWIRE OUTBOUND CALL STATE
// =========================================================

// Supabase is the permanent source of truth for SignalWire
// PSTN call state.
//
// IMPORTANT:
// Do NOT use an in-memory Map here.
// SignalWire webhooks and browser polling must always see
// the same state even if Render restarts or requests are
// handled by different processes.

// ---------------------------------------------------------
// SAVE SIGNALWIRE CALL STATE
// ---------------------------------------------------------

async function saveSignalWireCallState({
    parentCallId,
    childCallId = null,
    state,
    reason = null
}) {
    if (!parentCallId || !state) {
        console.warn(
            "âš ï¸ Cannot save SignalWire state: missing call ID or state."
        );

        return null;
    }

    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
        console.error(
            "âŒ Supabase secret configuration missing."
        );

        return null;
    }

    try {
        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/rpc/store_signalwire_call_state`,
            {
                method: "POST",

                headers: {
                    "Content-Type":
                        "application/json",

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`
                },

                body: JSON.stringify({
                    p_parent_call_id:
                        parentCallId,

                    p_child_call_id:
                        childCallId,

                    p_state:
                        state,

                    p_reason:
                        reason
                })
            }
        );

        const text =
            await response.text();

        if (!response.ok) {
            console.error(
                "âŒ Supabase SignalWire state save failed:",
                response.status,
                text
            );

            return null;
        }

        let data = null;

        try {
            data =
                text
                    ? JSON.parse(text)
                    : null;
        } catch {
            data = text;
        }

        console.log(
            "ðŸ’¾ Supabase SignalWire state saved:",
            {
                parentCallId,
                childCallId,
                state,
                reason
            }
        );

        return data;

    } catch (error) {

        console.error(
            "âŒ Error saving SignalWire call state:",
            error
        );

        return null;
    }
}


// =========================================================
// SIGNALWIRE OUTBOUND CALL STATE WEBHOOK
// =========================================================

app.post(
    "/api/signalwire/outbound-call-state",
    async (req, res) => {

        console.log(
            "ðŸ“¡ SIGNALWIRE OUTBOUND CALL STATE"
        );

        console.log(
            JSON.stringify(
                req.body,
                null,
                2
            )
        );

        const params =
            req.body?.params || {};

        const parentCallId =
            params.parent?.call_id ||
            params.call_id ||
            null;

        const childCallId =
            params.call_id ||
            null;

        const callState =
            String(
                params.call_state || ""
            ).toLowerCase();

        const endReason =
            params.end_reason ||
            null;

        if (
    parentCallId &&
    callState
) {

    await saveSignalWireCallState({
        parentCallId,
        childCallId,
        state: callState,
        reason: endReason
    });

    console.log(
        "📌 Stored SignalWire call state in Supabase:",
        {
            parentCallId,
            childCallId,
            state: callState,
            reason: endReason
        }
    );

    /*
     * =====================================================
     * LIVE MONITORING
     * =====================================================
     *
     * Find the Dialeaze customer associated with this
     * provider call.
     */

    try {

        const providerIds = [
            childCallId,
            parentCallId
        ].filter(Boolean);

        let usage = null;

        for (
            const providerId of providerIds
        ) {

            const usageResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/customer_call_usage` +
                    `?provider_call_id=eq.${encodeURIComponent(
                        providerId
                    )}` +
                    `&select=id,user_id,provider_call_id,caller_number,dialed_number,call_status,answered,answered_at,created_at` +
                    `&limit=1`,
                    {
                        method: "GET",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );

            const usageRows =
                await usageResponse.json();

            if (
                usageResponse.ok &&
                Array.isArray(usageRows) &&
                usageRows.length > 0
            ) {

                usage =
                    usageRows[0];

                break;

            }

        }

        if (usage?.user_id) {

            const monitoringState =
                normalizeLiveMonitoringState(
                    callState
                );

            const monitoringCall = {

                callId:
                    childCallId ||
                    parentCallId,

                parentCallId,

                childCallId:
                    childCallId || null,

                usageId:
                    usage.id,

                userId:
                    usage.user_id,

                direction:
                    "outbound",

                customerNumber:
                    usage.dialed_number ||
                    null,

                dialeazeNumber:
                    usage.caller_number ||
                    null,

                state:
                    monitoringState,

                createdAt:
                    usage.created_at ||
                    new Date().toISOString(),

                startedAt:
                    usage.created_at ||
                    new Date().toISOString(),

                answeredAt:
                    usage.answered_at ||
                    null

            };

            if (
                isLiveMonitoringActive(
                    monitoringState
                )
            ) {

                liveMonitoringCalls.set(
                    monitoringCall.callId,
                    monitoringCall
                );

                /*
                 * Also index the parent and child IDs so
                 * supervisor controls can find either leg.
                 */

                if (
                    parentCallId
                ) {

                    liveMonitoringCalls.set(
                        parentCallId,
                        monitoringCall
                    );

                }

                if (
                    childCallId
                ) {

                    liveMonitoringCalls.set(
                        childCallId,
                        monitoringCall
                    );

                }

            } else {

                liveMonitoringCalls.delete(
                    monitoringCall.callId
                );

                liveMonitoringCalls.delete(
                    parentCallId
                );

                liveMonitoringCalls.delete(
                    childCallId
                );

            }

        }

    } catch (monitoringError) {

        console.error(
            "Live Monitoring state update error:",
            monitoringError
        );

    }

}
else {

            console.warn(
                "âš ï¸ SignalWire call-state webhook missing call ID or state."
            );
        }

        return res.sendStatus(204);
    }
);


// =========================================================
// SIGNALWIRE OUTBOUND CONNECT STATUS WEBHOOK
// =========================================================

app.post(
    "/api/signalwire/outbound-connect-status",
    async (req, res) => {

        console.log(
            "ðŸ“¡ SIGNALWIRE OUTBOUND CONNECT STATUS"
        );

        console.log(
            JSON.stringify(
                req.body,
                null,
                2
            )
        );

        const params =
            req.body?.params || {};

        const callId =
            params.call_id ||
            null;

        const connectState =
            String(
                params.connect_state || ""
            ).toLowerCase();

        const failedReason =
            params.failed_reason ||
            null;

        if (
            callId &&
            connectState
        ) {

            const normalizedState =
                connectState === "failed"
                    ? "ended"
                    : connectState;

            await saveSignalWireCallState({
                parentCallId:
                    callId,

                childCallId:
                    null,

                state:
                    normalizedState,

                reason:
                    failedReason
            });

            console.log(
                "ðŸ“Œ Stored SignalWire connect state in Supabase:",
                {
                    callId,
                    state:
                        normalizedState,
                    reason:
                        failedReason
                }
            );

        } else {

            console.warn(
                "âš ï¸ SignalWire connect-status webhook missing call ID or state."
            );
        }

        return res.sendStatus(204);
    }
);


// =========================================================
// SIGNALWIRE OUTBOUND CALL STATE CHECK
// =========================================================

app.get(
    "/api/signalwire/outbound-call-state/:callId",
    async (req, res) => {

        const callId =
            req.params.callId;

        try {

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/signalwire_call_states` +
                    `?parent_call_id=eq.${encodeURIComponent(callId)}` +
                    `&select=parent_call_id,child_call_id,state,reason,updated_at` +
                    `&order=updated_at.desc&limit=20`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY
                        }
                    }
                );

            const data =
                await response.json();

            if (!response.ok) {

                console.error(
                    "âŒ Failed to read SignalWire call state:",
                    data
                );

                return res.status(500).json({
                    success: false,
                    error:
                        "Unable to read call state."
                });
            }

            res.set(
                "Cache-Control",
                "no-store, no-cache, must-revalidate, proxy-revalidate"
            );

            res.set(
                "Pragma",
                "no-cache"
            );

            res.set(
                "Expires",
                "0"
            );

            const states =
                Array.isArray(data)
                    ? data
                    : [];

            if (!states.length) {

                return res.json({
                    success: true,
                    found: false
                });
            }

            // -----------------------------------------------------
            // TERMINAL PSTN STATES ARE AUTHORITATIVE
            // -----------------------------------------------------
            // A browser/WebRTC parent can report "connected"
            // while the PSTN child is still ringing.
            //
            // Therefore, if a terminal PSTN state exists, always
            // return it instead of allowing a newer parent/connect
            // status to make the call appear active again.
            // -----------------------------------------------------

            const terminalStates = [
                "ended",
                "failed",
                "busy",
                "declined",
                "rejected",
                "canceled",
                "cancelled",
                "no_answer",
                "timeout"
            ];

            const terminalState =
                states.find(row =>
                    terminalStates.includes(
                        String(row?.state || "").toLowerCase()
                    )
                );

            const providerState =
                terminalState || states[0];

            return res.json({
                success: true,
                found: true,
                state:
                    providerState.state,
                reason:
                    providerState.reason || null,
                childCallId:
                    providerState.child_call_id || null,
                updatedAt:
                    providerState.updated_at
            });

        } catch (error) {

            console.error(
                "âŒ SignalWire call-state GET error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to check call state."
            });
        }
    }
);

// =========================================================
// SIGNALWIRE INBOUND SWML
// EXISTING DIALER/VOICEMAIL FLOW
// =========================================================

app.post(
    "/api/signalwire/inbound-swml",
    async (req, res) => {
        console.log("📞 SIGNALWIRE INBOUND CALL RECEIVED");

        console.log(
            "Inbound SWML request:",
            JSON.stringify(req.body, null, 2)
        );

        const voicemailActions = () => [
            {
                play: {
                    url:
                        "say: This is the Dialeaze voicemail. Please leave your message after the beep. Press pound when you are finished."
                }
            },

            {
                record: {
                    beep: true,
                    terminators: "#",
                    initial_timeout: 5,
                    end_silence_timeout: 5,
                    max_length: 120,
                    format: "mp3",

                    status_url:
                        "https://dialeaze.onrender.com/api/signalwire/voicemail-recording-callback"
                }
            },
{
    request: {
        url:
            "https://dialeaze.onrender.com/api/signalwire/voicemail-recording-callback",

        method:
            "POST",

        headers: {
            "Content-Type":
                "application/json"
        },

        body: {
            source:
                "swml_record_result",

            call_id:
                "%{call.call_id}",

            recording_url:
                "%{record_url}",

            record_result:
                "%{record_result}"
        },

        timeout:
            5
    }
},
            {
                play: {
                    url:
                        "say: Thank you for your message. We will get back to you as soon as possible. Goodbye."
                }
            },

            {
                hangup: {}
            }
        ];


        

        const normalDialeazeConnect = (
    result,
    privateAddress
) => ({
    connect: {
        // Ask for G.711 on the browser leg to avoid OPUS 48kHz transcoding.
        codecs:
            "PCMU,PCMA",

        to:
            privateAddress ||
            "/private/junaid-sabir",

                timeout:
                    30,

                answer_on_bridge:
                    false,

                call_state_events: [
                    "created",
                    "ringing",
                    "answered",
                    "ended"
                ],

                call_state_url:
                    "https://dialeaze.onrender.com/api/signalwire/inbound-call-state",

                status_url:
                    "https://dialeaze.onrender.com/api/signalwire/inbound-connect-status",

                result
            }
        });

let inboundPrivateAddress = null;

const result = [];

try {
            /*
             * The number that received the inbound call.
             */
            /*
 * SignalWire sends inbound calls to the customer's
 * private Subscriber address.
 *
 * Example:
 *
 * sip:junaid-sabir@SPACE.call.signalwire.com;context=private
 *
 * becomes:
 *
 * /private/junaid-sabir
 */
const rawInboundDestination =
    String(
        req.body?.call?.to ||
        req.body?.call?.to_number ||
        req.body?.call?.device?.params?.to ||
        req.body?.call?.device?.params?.to_number ||
        req.body?.params?.device?.params?.to ||
        req.body?.params?.device?.params?.to_number ||
        ""
    )
        .trim()
        .replace(/^sip:/i, "");




if (rawInboundDestination) {

    const destinationMatch =
        rawInboundDestination.match(
            /^([^@]+)@[^;]+;context=([^;]+)$/i
        );

    if (destinationMatch) {

        inboundPrivateAddress =
            `/${destinationMatch[2]}/${destinationMatch[1]}`;

    }

}


/*
 * Actual phone number, when SignalWire
 * provides it directly.
 */
const inboundNumber =
    String(
        req.body?.call?.to_number ||
        req.body?.call?.device?.params?.to_number ||
        req.body?.params?.device?.params?.to_number ||
        (
            /^\+[1-9]\d{7,14}$/.test(
                String(req.body?.call?.to || "").trim()
            )
                ? String(req.body?.call?.to).trim()
                : ""
        )
    ).trim();


/*
 * Original caller.
 */
const callerNumber =
    String(
        req.body?.call?.from ||
        req.body?.call?.from_number ||
        req.body?.call?.device?.params?.from ||
        req.body?.call?.device?.params?.from_number ||
        req.body?.params?.device?.params?.from ||
        req.body?.params?.device?.params?.from_number ||
        ""
    ).trim();

console.log(
    "🔎 INBOUND NUMBER RESOLUTION:",
    {
        rawInboundDestination,
        inboundNumber,
        callerNumber
    }
);

let assignedUserId =
    null;




/*
 * =========================================================
 * PRIMARY USER LOOKUP BY DIALEAZE PHONE NUMBER
 * =========================================================
 *
 * The inbound SignalWire call contains the actual Dialeaze
 * phone number in inboundNumber.
 *
 * phone_numbers.user_id tells us exactly which customer
 * owns that number.
 */
if (
    !assignedUserId &&
    /^\+[1-9]\d{7,14}$/.test(inboundNumber) &&
    SUPABASE_URL &&
    SUPABASE_SECRET_KEY
) {

    console.log(
        "🔎 Looking up Dialeaze owner by phone number:",
        inboundNumber
    );

    const numberResponse =
        await fetch(
            `${SUPABASE_URL}/rest/v1/phone_numbers` +
            `?phone_number=eq.${encodeURIComponent(inboundNumber)}` +
            `&status=eq.assigned` +
            `&select=user_id,phone_number,status` +
            `&limit=1`,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );

    const numberData =
        await numberResponse.json();

    console.log(
        "🔎 Dialeaze phone owner lookup result:",
        {
            ok: numberResponse.ok,
            status: numberResponse.status,
            data: numberData
        }
    );

    if (
        numberResponse.ok &&
        Array.isArray(numberData) &&
        numberData.length &&
        numberData[0].user_id
    ) {

        assignedUserId =
            numberData[0].user_id;

        console.log(
            "✅ Dialeaze owner found:",
            {
                assignedUserId,
                phoneNumber:
                    numberData[0].phone_number
            }
        );
    }
}
/*
 * =========================================================
 * FALLBACK USER LOOKUP
 * =========================================================
 *
 * If SignalWire supplied a real E.164 number,
 * resolve the owner from phone_numbers.
 */
if (
    !assignedUserId &&
    /^\+[1-9]\d{7,14}$/.test(inboundNumber) &&
    SUPABASE_URL &&
    SUPABASE_SECRET_KEY
) {

    const numberResponse =
        await fetch(
            `${SUPABASE_URL}/rest/v1/phone_numbers` +
            `?phone_number=eq.${encodeURIComponent(inboundNumber)}` +
            `&status=eq.assigned` +
            `&select=user_id` +
            `&limit=1`,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );


    const numberData =
        await numberResponse.json();


    if (
        numberResponse.ok &&
        Array.isArray(numberData) &&
        numberData.length
    ) {

        assignedUserId =
            numberData[0].user_id ||
            null;

    }

}


/*
 * If the phone-number fallback found the user,
 * resolve that user's private Subscriber address.
 */
if (
    assignedUserId &&
    !inboundPrivateAddress
) {

    const profileResponse =
        await fetch(
            `${SUPABASE_URL}/rest/v1/profiles` +
            `?id=eq.${encodeURIComponent(assignedUserId)}` +
            `&select=signalwire_private_address` +
            `&limit=1`,
            {
                method: "GET",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    Accept:
                        "application/json"
                }
            }
        );


    const profileData =
        await profileResponse.json();


    if (
        profileResponse.ok &&
        Array.isArray(profileData) &&
        profileData.length
    ) {

        inboundPrivateAddress =
            profileData[0].signalwire_private_address ||
            null;

    }

}
         
            /*
             * =====================================================
             * EXISTING VOICEMAIL FLOW
             * =====================================================
             *
             * If no routing rule matched, preserve
             * the existing Dialeaze voicemail behavior.
             */
            result.push({

                else:
                    voicemailActions()

            });


            return res.json({

                version:
                    "1.0.0",

                sections: {

                    main: [

                       normalDialeazeConnect(
    result,
    inboundPrivateAddress
)

                    ]
                }
            });


        } catch (error) {

            console.error(
    "❌ Inbound SWML error:",
    error
);


            /*
 * SAFETY FALLBACK
 *
 * If inbound call processing fails,
 * normal Dialeaze calling still works.
 */
            return res.json({

                version:
                    "1.0.0",

                sections: {

                    main: [

                        normalDialeazeConnect(
    [

                            {
                                when:
                                    "connect_result == 'failed'",

                                then:
                                    voicemailActions()
                            },

                            {
                                else: [

                                    {
                                        hangup: {}
                                    }

                                ]
                            }

                                ],
        inboundPrivateAddress
    )


                    ]
                }
            });
        }
    }
);

app.post("/api/signalwire/inbound-connect-status", (req, res) => {
    console.log("ðŸ“¡ SIGNALWIRE INBOUND CONNECT STATUS");

    console.log(
        JSON.stringify(req.body, null, 2)
    );

    return res.sendStatus(200);
});


// =========================================================
// SIGNALWIRE INBOUND CALL STATE WEBHOOK
// =========================================================

app.post(
    "/api/signalwire/inbound-call-state",
    async (req, res) => {

        try {

            console.log(
                "ðŸ“¡ SIGNALWIRE INBOUND CALL STATE"
            );

            console.log(
                JSON.stringify(
                    req.body,
                    null,
                    2
                )
            );

            const call =
                req.body?.call ||
                {};

            const params =
                req.body?.params ||
                {};

            const deviceParams =
                params.device?.params ||
                call.device?.params ||
                {};

            const callId =
                call.call_id ||
                params.call_id ||
                null;

            const parentCallId =
                params.parent?.call_id ||
                call.parent?.call_id ||
                null;

            const callState =
                call.call_state ||
                params.call_state ||
                null;

            const rawFrom =
                deviceParams.from ||
                call.from_number ||
                call.from ||
                null;

            const rawTo =
                deviceParams.to ||
                call.to_number ||
                call.to ||
                null;

            const fromNumber =
                rawFrom
                    ? String(rawFrom)
                        .replace(/^sip:/i, "")
                        .split("@")[0]
                    : null;

            const rawDestination =
                rawTo
                    ? String(rawTo)
                        .replace(/^sip:/i, "")
                    : null;

            /*
             * Example:
             *
             * sip:junaid-sabir@SPACE.call.signalwire.com;context=private
             *
             * becomes:
             *
             * /private/junaid-sabir
             */

            let privateAddress = null;

            if (rawDestination) {

                const destinationMatch =
                    rawDestination.match(
                        /^([^@]+)@[^;]+;context=([^;]+)$/i
                    );

                if (destinationMatch) {

                    const subscriberName =
                        destinationMatch[1];

                    const context =
                        destinationMatch[2];

                    privateAddress =
                        `/${context}/${subscriberName}`;

                }

            }

            if (!callId) {

                console.warn(
                    "âš ï¸ Inbound call-state missing call ID."
                );

                return res.sendStatus(204);
            }

            console.log(
                "ðŸ“ž Parsed inbound destination:",
                {
                    rawDestination,
                    privateAddress
                }
            );

            // -----------------------------------------
            // Find the Dialeaze customer by the
            // SignalWire private Subscriber address.
            // -----------------------------------------

            let userId = null;

            let customerPhoneNumber = null;

            if (privateAddress) {

                const profileResponse =
                    await fetch(
                        `${SUPABASE_URL}/rest/v1/profiles` +
                        `?signalwire_private_address=eq.${encodeURIComponent(privateAddress)}` +
                        `&signalwire_provisioned=eq.true` +
                        `&select=id,phone_number`,

                        {
                            method: "GET",

                            headers: {
                                Authorization:
                                    `Bearer ${SUPABASE_SECRET_KEY}`,

                                apikey:
                                    SUPABASE_SECRET_KEY,

                                Accept:
                                    "application/json"
                            }
                        }
                    );

                const profileData =
                    await profileResponse.json();

                if (
                    profileResponse.ok &&
                    Array.isArray(profileData) &&
                    profileData.length > 0
                ) {

                    userId =
                        profileData[0].id;

                    customerPhoneNumber =
                        profileData[0].phone_number ||
                        null;

                } else if (!profileResponse.ok) {

                    console.error(
                        "âŒ Failed to find Dialeaze profile:",
                        profileData
                    );

                }

            }

            console.log(
                "ðŸ“ž Inbound call mapping:",
                {
                    callId,
                    parentCallId,
                    callState,
                    fromNumber,
                    toNumber:
                        customerPhoneNumber,
                    privateAddress,
                    userId
                }
            );
// =========================================================
// LIVE MONITORING — INBOUND CALL
// =========================================================

try {

    if (
        userId &&
        callId &&
        callState
    ) {

        const monitoringState =
            normalizeLiveMonitoringState(
                callState
            );

        const monitoringCall = {

            callId,

            parentCallId:
                parentCallId || null,

            childCallId:
                null,

            usageId:
                null,

            userId,

            direction:
                "inbound",

            customerNumber:
                fromNumber ||
                "Unknown",

            dialeazeNumber:
                customerPhoneNumber ||
                null,

            state:
                monitoringState,

            createdAt:
                new Date().toISOString(),

            startedAt:
                new Date().toISOString(),

            answeredAt:
                monitoringState === "connected"
                    ? new Date().toISOString()
                    : null

        };

        if (
            isLiveMonitoringActive(
                monitoringState
            )
        ) {

            liveMonitoringCalls.set(
                callId,
                monitoringCall
            );

            if (
                parentCallId
            ) {

                liveMonitoringCalls.set(
                    parentCallId,
                    monitoringCall
                );

            }

        } else {

            liveMonitoringCalls.delete(
                callId
            );

            if (
                parentCallId
            ) {

                liveMonitoringCalls.delete(
                    parentCallId
                );

            }

        }

    }

} catch (monitoringError) {

    console.error(
        "Inbound Live Monitoring update error:",
        monitoringError
    );

}
            // -----------------------------------------
            // Create voicemail placeholder.
            //
            // IMPORTANT:
            // SignalWire's recording callback uses
            // the parent call ID.
            // -----------------------------------------

            const voicemailCallId =
                parentCallId ||
                callId;

            if (
                userId &&
                callState === "created"
            ) {

                const existingResponse =
                    await fetch(
                        `${SUPABASE_URL}/rest/v1/voicemails` +
                        `?provider_call_id=eq.${encodeURIComponent(voicemailCallId)}` +
                        `&select=id`,

                        {
                            method: "GET",

                            headers: {
                                Authorization:
                                    `Bearer ${SUPABASE_SECRET_KEY}`,

                                apikey:
                                    SUPABASE_SECRET_KEY,

                                Accept:
                                    "application/json"
                            }
                        }
                    );

                const existingData =
                    await existingResponse.json();

                if (
                    existingResponse.ok &&
                    Array.isArray(existingData) &&
                    existingData.length === 0
                ) {

                    const insertResponse =
                        await fetch(
                            `${SUPABASE_URL}/rest/v1/voicemails`,

                            {
                                method: "POST",

                                headers: {
                                    Authorization:
                                        `Bearer ${SUPABASE_SECRET_KEY}`,

                                    apikey:
                                        SUPABASE_SECRET_KEY,

                                    "Content-Type":
                                        "application/json",

                                    Prefer:
                                        "return=minimal"
                                },

                                body:
                                    JSON.stringify({
                                        user_id:
                                            userId,

                                        provider_call_id:
                                            voicemailCallId,

                                        caller_number:
                                            fromNumber,

                                        dialed_number:
                                            customerPhoneNumber,

                                        status:
                                            "processing"
                                    })
                            }
                        );

                    if (!insertResponse.ok) {

                        const insertData =
                            await insertResponse.text();

                        console.error(
                            "âŒ Failed to create voicemail record:",
                            insertData
                        );

                    } else {

                        console.log(
                            "âœ… Voicemail placeholder created:",
                            voicemailCallId
                        );

                    }

                } else if (!existingResponse.ok) {

                    console.error(
                        "âŒ Failed to check existing voicemail:",
                        existingData
                    );

                }

            }

            return res.sendStatus(204);

        } catch (error) {

            console.error(
                "âŒ Inbound call-state error:",
                error
            );

            return res.sendStatus(204);
        }

    }
);
// =========================================================
// SIGNALWIRE INBOUND SMS WEBHOOK
// =========================================================

app.post(
    "/api/signalwire/inbound-message",
    async (req, res) => {
        try {

            console.log(
                "ðŸ’¬ SIGNALWIRE INBOUND SMS RECEIVED"
            );

            console.log(
                "Inbound message payload:",
                JSON.stringify(req.body, null, 2)
            );

            const message =
                req.body?.message ||
                req.body?.data?.message ||
                req.body;

            const from =
                message?.from ||
                message?.source?.phone_number ||
                null;

            const to =
                message?.to ||
                message?.destination?.phone_number ||
                null;

            const body =
                message?.body ||
                message?.text ||
                "";

            const providerMessageId =
                message?.message_id ||
                message?.id ||
                null;

            if (!from || !to || !body) {

                console.warn(
                    "âš ï¸ Inbound SMS missing required fields:",
                    {
                        from,
                        to,
                        body
                    }
                );

                return res.status(400).json({
                    success: false,
                    error:
                        "Invalid inbound SMS payload."
                });
            }

            // -------------------------------------------------
            // Find the Dialeaze user who owns this SignalWire
            // phone number.
            // -------------------------------------------------

            // -------------------------------------------------
// Find the Dialeaze user who owns this number
// -------------------------------------------------

const phoneNumberResponse =
    await fetch(
        `${SUPABASE_URL}/rest/v1/phone_numbers` +
        `?phone_number=eq.${encodeURIComponent(to)}` +
        `&status=eq.assigned` +
        `&select=user_id`,
        {
            method: "GET",
            headers: {
                Authorization:
                    `Bearer ${SUPABASE_SECRET_KEY}`,
                apikey:
                    SUPABASE_SECRET_KEY,
                Accept:
                    "application/json"
            }
        }
    );

const phoneNumberData =
    await phoneNumberResponse.json();

if (
    !phoneNumberResponse.ok ||
    !Array.isArray(phoneNumberData) ||
    !phoneNumberData.length
) {

    console.warn(
        "âš ï¸ No Dialeaze user found for inbound SMS number:",
        to
    );

    return res.status(200).json({
        success: true,
        stored: false,
        reason:
            "No Dialeaze user owns this phone number."
    });
}

const userId =
    phoneNumberData[0].user_id;

            // -------------------------------------------------
            // Save inbound message to Supabase
            // -------------------------------------------------

            const messageRecord = {
                user_id:
                    userId,

                provider_message_id:
                    providerMessageId,

                from_number:
                    from,

                to_number:
                    to,

                body:
                    body,

                direction:
                    "inbound",

                status:
                    "received"
            };

            const saveResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/messages`,
                    {
                        method: "POST",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            "Content-Type":
                                "application/json",
                            Prefer:
                                "return=representation"
                        },
                        body:
                            JSON.stringify(
                                messageRecord
                            )
                    }
                );

            const savedMessage =
                await saveResponse.json();

            if (!saveResponse.ok) {

                console.error(
                    "âŒ Failed to save inbound SMS:",
                    savedMessage
                );

                return res.status(500).json({
                    success: false,
                    error:
                        "Unable to save inbound message."
                });
            }

            console.log(
                "âœ… Inbound SMS saved to Supabase."
            );

            return res.status(200).json({
    version: "1.0.0",
    sections: {
        main: []
    }
});

        } catch (error) {

            console.error(
                "âŒ Inbound SMS webhook error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Inbound SMS processing failed."
            });
        }
    }
);


// =========================================================
// DIALEAZE VOICEMAIL API
// =========================================================

app.get(
    "/api/voicemails",
    async (req, res) => {

        try {

            // -------------------------------------------------
            // Authenticate the logged-in Dialeaze customer
            // -------------------------------------------------

            const auth =
                await authenticateRequest(req);

            if (!auth.success) {

                return res
                    .status(auth.status)
                    .json({
                        success: false,
                        error: auth.error
                    });

            }

            const userId =
                auth.user.id;

            // -------------------------------------------------
            // Load only this customer's voicemails
            // -------------------------------------------------

            const voicemailResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/voicemails` +
                    `?user_id=eq.${encodeURIComponent(userId)}` +
                    `&select=id,provider_call_id,caller_number,dialed_number,recording_id,recording_url,duration_seconds,status,created_at,updated_at` +
                    `&order=created_at.desc`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"
                        }
                    }
                );

            const voicemailData =
                await voicemailResponse.json();

            if (!voicemailResponse.ok) {

                console.error(
                    "âŒ Failed to load voicemails:",
                    voicemailData
                );

                return res
                    .status(500)
                    .json({
                        success: false,
                        error:
                            "Unable to load your voicemails."
                    });

            }

            // -------------------------------------------------
            // Return the customer's voicemail list
            // -------------------------------------------------

            return res.json({
                success: true,
                voicemails:
                    Array.isArray(voicemailData)
                        ? voicemailData
                        : []
            });

        } catch (error) {

            console.error(
                "âŒ Voicemail API error:",
                error
            );

            return res
                .status(500)
                .json({
                    success: false,
                    error:
                        "Unable to load your voicemails."
                });

        }

    }
);

// =========================================================
// DIALEAZE DELETE VOICEMAIL API
// =========================================================

app.delete(
    "/api/voicemails/:id",
    async (req, res) => {

        try {

            // -------------------------------------------------
            // Authenticate the logged-in Dialeaze customer
            // -------------------------------------------------

            const auth =
                await authenticateRequest(req);

            if (!auth.success) {

                return res
                    .status(auth.status)
                    .json({
                        success: false,
                        error: auth.error
                    });

            }

            const userId =
                auth.user.id;

            const voicemailId =
                req.params.id;

            if (!voicemailId) {

                return res
                    .status(400)
                    .json({
                        success: false,
                        error:
                            "Voicemail ID is required."
                    });

            }

            // -------------------------------------------------
            // Delete ONLY a voicemail belonging to this user
            // -------------------------------------------------

            const deleteResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/voicemails` +
                    `?id=eq.${encodeURIComponent(voicemailId)}` +
                    `&user_id=eq.${encodeURIComponent(userId)}`,
                    {
                        method: "DELETE",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json",

                            Prefer:
                                "return=representation"
                        }
                    }
                );

            const deleteData =
                await deleteResponse.json();

            if (!deleteResponse.ok) {

                console.error(
                    "âŒ Failed to delete voicemail:",
                    deleteData
                );

                return res
                    .status(500)
                    .json({
                        success: false,
                        error:
                            "Unable to delete voicemail."
                    });

            }

            // -------------------------------------------------
            // No matching voicemail means:
            // - voicemail does not exist
            // - OR it belongs to another user
            // -------------------------------------------------

            if (
                !Array.isArray(deleteData) ||
                deleteData.length === 0
            ) {

                return res
                    .status(404)
                    .json({
                        success: false,
                        error:
                            "Voicemail not found."
                    });

            }

            // -------------------------------------------------
            // Successfully deleted
            // -------------------------------------------------

            console.log(
                "ðŸ—‘ï¸ Voicemail deleted:",
                {
                    voicemailId,
                    userId
                }
            );

            return res.json({
                success: true,
                message:
                    "Voicemail deleted successfully."
            });

        } catch (error) {

            console.error(
                "âŒ Delete voicemail API error:",
                error
            );

            return res
                .status(500)
                .json({
                    success: false,
                    error:
                        "Unable to delete voicemail."
                });

        }

    }
);

// =========================================================
// DIALEAZE CRM
// =========================================================
//
// Organization-wide customer management.
//
// Every CRM contact belongs to an organization.
// Team members therefore share the same CRM.
//
// =========================================================


// ---------------------------------------------------------
// CRM: GET CONTACTS
// ---------------------------------------------------------

app.get(
    "/api/crm/contacts",
    async (req, res) => {

        try {

            const access =
                await requireOrganizationMember(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });

            }

            const organizationId =
                access.organization.id;

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/crm_contacts` +
                    `?organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}` +
                    `&select=id,organization_id,name,phone_number,email,comments,assigned_to,assigned_at,created_by,created_at,updated_at` +
                    `&order=created_at.desc`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            Accept:
                                "application/json"
                        }
                    }
                );

            const contacts =
                await response.json();

            if (!response.ok) {

                console.error(
                    "CRM contacts lookup error:",
                    contacts
                );

                return res.status(
                    response.status
                ).json({
                    success: false,
                    error:
                        contacts?.message ||
                        "Unable to load CRM contacts."
                });

            }

            return res.json({
                success: true,
                contacts:
                    Array.isArray(contacts)
                        ? contacts
                        : []
            });

        } catch (error) {

            console.error(
                "CRM GET contacts error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to load CRM contacts."
            });

        }

    }
);


// ---------------------------------------------------------
// CRM: GET TEAM MEMBERS
// ---------------------------------------------------------

app.get(
    "/api/crm/members",
    async (req, res) => {

        try {

            const access =
                await requireOrganizationMember(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });

            }

            const organizationId =
                access.organization.id;

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organization_members` +
                    `?organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}` +
                    `&status=eq.active` +
                    `&select=id,user_id,email,role,status,joined_at` +
                    `&order=created_at.asc`,
                    {
                        method: "GET",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            Accept:
                                "application/json"
                        }
                    }
                );

            const members =
                await response.json();

            if (!response.ok) {

                console.error(
                    "CRM members lookup error:",
                    members
                );

                return res.status(
                    response.status
                ).json({
                    success: false,
                    error:
                        members?.message ||
                        "Unable to load CRM team members."
                });

            }

            const memberList =
                Array.isArray(members)
                    ? await Promise.all(
                        members.map(
                            async member => {

                                let profile = null;

                                try {

                                    const profileResponse =
                                        await fetch(
                                            `${SUPABASE_URL}/rest/v1/profiles` +
                                            `?id=eq.${encodeURIComponent(
                                                member.user_id
                                            )}` +
                                            `&select=full_name,phone_number` +
                                            `&limit=1`,
                                            {
                                                method: "GET",
                                                headers: {
                                                    Authorization:
                                                        `Bearer ${SUPABASE_SECRET_KEY}`,
                                                    apikey:
                                                        SUPABASE_SECRET_KEY,
                                                    Accept:
                                                        "application/json"
                                                }
                                            }
                                        );

                                    const profileData =
                                        await profileResponse.json();

                                    if (
                                        profileResponse.ok &&
                                        Array.isArray(profileData) &&
                                        profileData.length
                                    ) {
                                        profile =
                                            profileData[0];
                                    }

                                } catch (
                                    profileError
                                ) {

                                    console.warn(
                                        "CRM member profile lookup failed:",
                                        profileError
                                    );

                                }

                               return {

    id:
        member.user_id,

    user_id:
        member.user_id,

    membershipId:
        member.id,

    name:
        profile?.full_name ||
        member.email ||
        "Team Member",

    full_name:
        profile?.full_name ||
        member.email ||
        "Team Member",

    email:
        member.email ||
        "",

    role:
        member.role,

    status:
        member.status

};
                            }
                        )
                    )
                    : [];

            return res.json({
                success: true,
                members: memberList
            });

        } catch (error) {

            console.error(
                "CRM GET members error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to load CRM team members."
            });

        }

    }
);


// ---------------------------------------------------------
// CRM: CREATE CONTACT
// ---------------------------------------------------------

app.post(
    "/api/crm/contacts",
    async (req, res) => {

        try {

            const access =
                await requireOrganizationMember(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });

            }

            const organizationId =
                access.organization.id;

            const userId =
                access.user.id;

            const name =
                String(
                    req.body?.name || ""
                ).trim();

            const phoneNumber =
                String(
                    req.body?.phone_number || ""
                ).trim();

            const email =
                String(
                    req.body?.email || ""
                ).trim();

            const comments =
                String(
                    req.body?.comments || ""
                ).trim();

            if (!name) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Customer name is required."
                });

            }

            if (!phoneNumber) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Customer phone number is required."
                });

            }

            if (name.length > 150) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Customer name is too long."
                });

            }

            if (phoneNumber.length > 30) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Phone number is too long."
                });

            }

            if (email.length > 255) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Email address is too long."
                });

            }

            if (comments.length > 10000) {

                return res.status(400).json({
                    success: false,
                    error:
                        "Comments are too long."
                });

            }

            const contactRecord = {

                organization_id:
                    organizationId,

                name:
                    name,

                phone_number:
                    phoneNumber,

                email:
                    email || null,

                comments:
                    comments || null,

                assigned_to:
                    null,

                assigned_at:
                    null,

                created_by:
                    userId

            };

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/crm_contacts`,
                    {
                        method: "POST",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            "Content-Type":
                                "application/json",
                            Accept:
                                "application/json",
                            Prefer:
                                "return=representation"
                        },
                        body:
                            JSON.stringify(
                                contactRecord
                            )
                    }
                );

            const data =
                await response.json();

            if (!response.ok) {

                console.error(
                    "CRM create contact error:",
                    data
                );

                if (
                    data?.code === "23505"
                ) {

                    return res.status(409).json({
                        success: false,
                        error:
                            "A customer with this phone number already exists in your CRM."
                    });

                }

                return res.status(
                    response.status
                ).json({
                    success: false,
                    error:
                        data?.message ||
                        "Unable to create CRM contact."
                });

            }

            return res.status(201).json({

                success: true,

                contact:
                    Array.isArray(data)
                        ? data[0]
                        : data

            });

        } catch (error) {

            console.error(
                "CRM create contact exception:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to create CRM contact."
            });

        }

    }
);

// ---------------------------------------------------------
// CRM: IMPORT CONTACTS
// ---------------------------------------------------------
//
// Bulk import customer records from CSV / XLSX / XLS.
//
// The frontend sends already-mapped contacts in this format:
//
// {
//     name,
//     phone_number,
//     email,
//     comments
// }
//
// Duplicate phone numbers are skipped automatically because
// crm_contacts has a unique organization_id + phone_number
// constraint.
// ---------------------------------------------------------

app.post(
    "/api/crm/import",
    async (req, res) => {

        try {

            const access =
                await requireOrganizationMember(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });

            }


            const organizationId =
                access.organization.id;


            const userId =
                access.user.id;


            const contacts =
                Array.isArray(
                    req.body?.contacts
                )
                    ? req.body.contacts
                    : [];


            if (
                contacts.length === 0
            ) {

                return res.status(400).json({

                    success: false,

                    error:
                        "No customer records were provided.",

                    imported: 0,

                    duplicates: 0,

                    invalid: 0,

                    total: 0

                });

            }


            /*
             * Protect the endpoint from accidentally
             * receiving an enormous request.
             */
            if (
                contacts.length > 2000
            ) {

                return res.status(400).json({

                    success: false,

                    error:
                        "You can import a maximum of 2,000 customers at a time.",

                    imported: 0,

                    duplicates: 0,

                    invalid: contacts.length,

                    total: contacts.length

                });

            }


            let invalid =
                0;


            let duplicateCount =
                0;


            const uniqueContacts =
                [];

            
            const seenPhones =
                new Set();


            /*
             * Validate and normalize the incoming
             * customer records.
             */
            for (
                const contact of contacts
            ) {

                const name =
                    String(
                        contact?.name || ""
                    ).trim();


                const phoneNumber =
                    String(
                        contact?.phone_number || ""
                    ).trim();


                const email =
                    String(
                        contact?.email || ""
                    ).trim();


                const comments =
                    String(
                        contact?.comments || ""
                    ).trim();


                /*
                 * Name and phone are required.
                 */
                if (
                    !name ||
                    !phoneNumber
                ) {

                    invalid++;

                    continue;

                }


                /*
                 * Respect the same field limits
                 * used by the normal Create Contact API.
                 */
                if (
                    name.length > 150 ||
                    phoneNumber.length > 30 ||
                    email.length > 255 ||
                    comments.length > 10000
                ) {

                    invalid++;

                    continue;

                }


                /*
                 * Prevent duplicate phone numbers
                 * inside the same uploaded file.
                 *
                 * We use the exact phone string after
                 * trimming, matching the CRM's current
                 * uniqueness rule.
                 */
                const phoneKey =
                    phoneNumber;


                if (
                    seenPhones.has(
                        phoneKey
                    )
                ) {

                    duplicateCount++;

                    continue;

                }


                seenPhones.add(
                    phoneKey
                );


                uniqueContacts.push({

                    organization_id:
                        organizationId,

                    name:
                        name,

                    phone_number:
                        phoneNumber,

                    email:
                        email || null,

                    comments:
                        comments || null,

                    assigned_to:
                        null,

                    assigned_at:
                        null,

                    created_by:
                        userId

                });

            }


            /*
             * Everything was invalid or duplicated
             * inside the uploaded file.
             */
            if (
                uniqueContacts.length === 0
            ) {

                return res.json({

                    success: true,

                    imported: 0,

                    duplicates:
                        duplicateCount,

                    invalid:
                        invalid,

                    total:
                        contacts.length

                });

            }


            /*
             * Bulk insert.
             *
             * resolution=ignore-duplicates tells
             * PostgREST to skip rows that violate the
             * organization_id + phone_number unique index.
             */
            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/crm_contacts?on_conflict=organization_id,phone_number`,
                    {
                        method: "POST",

                        headers: {

                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            "Content-Type":
                                "application/json",

                            Accept:
                                "application/json",

                            Prefer:
                                "resolution=ignore-duplicates,return=representation"

                        },

                        body:
                            JSON.stringify(
                                uniqueContacts
                            )

                    }
                );


            const data =
                await response.json();


            if (
                !response.ok
            ) {

                console.error(
                    "CRM bulk import error:",
                    data
                );


                return res.status(
                    response.status
                ).json({

                    success: false,

                    error:
                        data?.message ||
                        data?.hint ||
                        "Unable to import CRM customers.",

                    imported: 0,

                    duplicates:
                        duplicateCount,

                    invalid:
                        invalid,

                    total:
                        contacts.length

                });

            }


            /*
             * With resolution=ignore-duplicates,
             * Supabase returns the rows that were
             * actually inserted.
             */
            const imported =
                Array.isArray(data)
                    ? data.length
                    : 0;


            /*
             * Any valid records that were not inserted
             * were already present in the organization.
             */
            const databaseDuplicates =
                uniqueContacts.length -
                imported;


            const duplicates =
                duplicateCount +
                databaseDuplicates;


            return res.json({

                success: true,

                imported:
                    imported,

                duplicates:
                    duplicates,

                invalid:
                    invalid,

                total:
                    contacts.length

            });


        } catch (error) {

            console.error(
                "CRM bulk import exception:",
                error
            );


            return res.status(500).json({

                success: false,

                error:
                    "Unable to import CRM customers.",

                imported: 0,

                duplicates: 0,

                invalid: 0,

                total:
                    Array.isArray(
                        req.body?.contacts
                    )
                        ? req.body.contacts.length
                        : 0

            });

        }

    }
);
// ---------------------------------------------------------
// CRM: UPDATE CONTACT
// ---------------------------------------------------------

app.patch(
    "/api/crm/contacts/:id",
    async (req, res) => {

        try {

            const access =
                await requireOrganizationMember(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });

            }

            const organizationId =
                access.organization.id;

            const contactId =
                String(
                    req.params.id || ""
                ).trim();

            if (!contactId) {

                return res.status(400).json({
                    success: false,
                    error:
                        "CRM contact ID is required."
                });

            }

            const updateData = {};

            if (
                Object.prototype.hasOwnProperty.call(
                    req.body || {},
                    "name"
                )
            ) {

                const name =
                    String(
                        req.body.name || ""
                    ).trim();

                if (!name) {

                    return res.status(400).json({
                        success: false,
                        error:
                            "Customer name cannot be empty."
                    });

                }

                updateData.name =
                    name;

            }

            if (
                Object.prototype.hasOwnProperty.call(
                    req.body || {},
                    "phone_number"
                )
            ) {

                const phoneNumber =
                    String(
                        req.body.phone_number || ""
                    ).trim();

                if (!phoneNumber) {

                    return res.status(400).json({
                        success: false,
                        error:
                            "Customer phone number cannot be empty."
                    });

                }

                updateData.phone_number =
                    phoneNumber;

            }

            if (
                Object.prototype.hasOwnProperty.call(
                    req.body || {},
                    "email"
                )
            ) {

                const email =
                    String(
                        req.body.email || ""
                    ).trim();

                updateData.email =
                    email || null;

            }

            if (
                Object.prototype.hasOwnProperty.call(
                    req.body || {},
                    "comments"
                )
            ) {

                const comments =
                    String(
                        req.body.comments || ""
                    ).trim();

                updateData.comments =
                    comments || null;

            }

            if (
                Object.prototype.hasOwnProperty.call(
                    req.body || {},
                    "assigned_to"
                )
            ) {

                const assignedTo =
                    String(
                        req.body.assigned_to || ""
                    ).trim();

                if (!assignedTo) {

                    updateData.assigned_to =
                        null;

                    updateData.assigned_at =
                        null;

                } else {

                    // Verify that the selected person
                    // actually belongs to this organization.

                    const memberResponse =
                        await fetch(
                            `${SUPABASE_URL}/rest/v1/organization_members` +
                            `?organization_id=eq.${encodeURIComponent(
                                organizationId
                            )}` +
                            `&user_id=eq.${encodeURIComponent(
                                assignedTo
                            )}` +
                            `&status=eq.active` +
                            `&select=user_id` +
                            `&limit=1`,
                            {
                                method: "GET",
                                headers: {
                                    Authorization:
                                        `Bearer ${SUPABASE_SECRET_KEY}`,
                                    apikey:
                                        SUPABASE_SECRET_KEY,
                                    Accept:
                                        "application/json"
                                }
                            }
                        );

                    const memberData =
                        await memberResponse.json();

                    if (
                        !memberResponse.ok
                    ) {

                        return res.status(500).json({
                            success: false,
                            error:
                                "Unable to verify the selected team member."
                        });

                    }

                    if (
                        !Array.isArray(
                            memberData
                        ) ||
                        memberData.length === 0
                    ) {

                        return res.status(400).json({
                            success: false,
                            error:
                                "The selected team member does not belong to your organization."
                        });

                    }

                    updateData.assigned_to =
                        assignedTo;

                    updateData.assigned_at =
                        new Date().toISOString();

                }

            }

            if (
                Object.keys(updateData).length === 0
            ) {

                return res.status(400).json({
                    success: false,
                    error:
                        "No CRM changes were provided."
                });

            }

            updateData.updated_at =
                new Date().toISOString();

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/crm_contacts` +
                    `?id=eq.${encodeURIComponent(
                        contactId
                    )}` +
                    `&organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}`,
                    {
                        method: "PATCH",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            "Content-Type":
                                "application/json",
                            Accept:
                                "application/json",
                            Prefer:
                                "return=representation"
                        },
                        body:
                            JSON.stringify(
                                updateData
                            )
                    }
                );

            const data =
                await response.json();

            if (!response.ok) {

                console.error(
                    "CRM update contact error:",
                    data
                );

                return res.status(
                    response.status
                ).json({
                    success: false,
                    error:
                        data?.message ||
                        "Unable to update CRM contact."
                });

            }

            if (
                !Array.isArray(data) ||
                data.length === 0
            ) {

                return res.status(404).json({
                    success: false,
                    error:
                        "CRM contact not found."
                });

            }

            return res.json({
                success: true,
                contact:
                    data[0]
            });

        } catch (error) {

            console.error(
                "CRM update contact exception:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to update CRM contact."
            });

        }

    }
);


// ---------------------------------------------------------
// CRM: DELETE CONTACT
// ---------------------------------------------------------

app.delete(
    "/api/crm/contacts/:id",
    async (req, res) => {

        try {

            const access =
                await requireOrganizationAdmin(req);

            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });

            }

            const organizationId =
                access.organization.id;

            const contactId =
                String(
                    req.params.id || ""
                ).trim();

            if (!contactId) {

                return res.status(400).json({
                    success: false,
                    error:
                        "CRM contact ID is required."
                });

            }

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/crm_contacts` +
                    `?id=eq.${encodeURIComponent(
                        contactId
                    )}` +
                    `&organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}`,
                    {
                        method: "DELETE",
                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,
                            apikey:
                                SUPABASE_SECRET_KEY,
                            Accept:
                                "application/json"
                        }
                    }
                );

            const data =
                await response.json();

            if (!response.ok) {

                console.error(
                    "CRM delete contact error:",
                    data
                );

                return res.status(
                    response.status
                ).json({
                    success: false,
                    error:
                        data?.message ||
                        "Unable to delete CRM contact."
                });

            }

            return res.json({
                success: true
            });

        } catch (error) {

            console.error(
                "CRM delete contact exception:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Unable to delete CRM contact."
            });

        }

    }
);
// =========================================================
// DIALEAZE OWNER CRM
// PLATFORM OWNER ONLY
// =========================================================
//
// These endpoints allow the Dialeaze platform owner to:
//
// 1. See every Dialeaze organization.
// 2. See how many CRM contacts each organization has.
// 3. Open one organization and see its CRM contacts.
//
// This is completely separate from the customer CRM APIs.
// =========================================================


// ---------------------------------------------------------
// OWNER CRM: GET ALL ORGANIZATIONS
// ---------------------------------------------------------

app.get(
    "/api/owner/crm/organizations",
    async (req, res) => {

        try {

            const access =
                await requirePlatformOwner(req);


            if (!access.success) {

                return res.status(
                    access.status
                ).json({
                    success: false,
                    error: access.error
                });

            }


            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/organizations` +
                    `?select=id,name,owner_user_id,plan,status,created_at,updated_at,crm_contacts(count)` +
                    `&order=created_at.desc`,
                    {
                        method: "GET",
                        headers: {

                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"

                        }
                    }
                );


            const organizations =
                await response.json();


            if (!response.ok) {

                console.error(
                    "Owner CRM organizations lookup error:",
                    organizations
                );


                return res.status(
                    response.status
                ).json({

                    success: false,

                    error:
                        organizations?.message ||
                        "Unable to load organizations."

                });

            }


            const formatted =
                Array.isArray(
                    organizations
                )
                    ? organizations.map(
                        function (organization) {

                            const count =
                                Array.isArray(
                                    organization.crm_contacts
                                ) &&
                                organization.crm_contacts[0]
                                    ? Number(
                                        organization
                                            .crm_contacts[0]
                                            .count || 0
                                    )
                                    : 0;


                            return {

                                id:
                                    organization.id,

                                name:
                                    organization.name,

                                owner_user_id:
                                    organization.owner_user_id,

                                plan:
                                    organization.plan,

                                status:
                                    organization.status,

                                created_at:
                                    organization.created_at,

                                updated_at:
                                    organization.updated_at,

                                contact_count:
                                    count

                            };

                        }
                    )
                    : [];


            return res.json({

                success: true,

                organizations:
                    formatted

            });


        } catch (error) {

            console.error(
                "Owner CRM organizations exception:",
                error
            );


            return res.status(500).json({

                success: false,

                error:
                    "Unable to load Owner CRM organizations."

            });

        }

    }
);


// ---------------------------------------------------------
// OWNER CRM: GET CONTACTS FOR ONE ORGANIZATION
// ---------------------------------------------------------

app.get(
    "/api/owner/crm/organizations/:organizationId/contacts",
    async (req, res) => {

        try {

            const access =
                await requirePlatformOwner(req);


            if (!access.success) {

                return res.status(
                    access.status
                ).json({

                    success: false,

                    error:
                        access.error

                });

            }


            const organizationId =
                String(
                    req.params.organizationId ||
                    ""
                ).trim();


            if (!organizationId) {

                return res.status(400).json({

                    success: false,

                    error:
                        "Organization ID is required."

                });

            }


            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/crm_contacts` +
                    `?organization_id=eq.${encodeURIComponent(
                        organizationId
                    )}` +
                    `&select=id,organization_id,name,phone_number,email,comments,assigned_to,assigned_at,created_by,created_at,updated_at` +
                    `&order=created_at.desc`,
                    {
                        method: "GET",
                        headers: {

                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            Accept:
                                "application/json"

                        }
                    }
                );


            const contacts =
                await response.json();


            if (!response.ok) {

                console.error(
                    "Owner CRM contacts lookup error:",
                    contacts
                );


                return res.status(
                    response.status
                ).json({

                    success: false,

                    error:
                        contacts?.message ||
                        "Unable to load organization CRM contacts."

                });

            }


            return res.json({

                success: true,

                organization_id:
                    organizationId,

                contacts:
                    Array.isArray(contacts)
                        ? contacts
                        : []

            });


        } catch (error) {

            console.error(
                "Owner CRM contacts exception:",
                error
            );


            return res.status(500).json({

                success: false,

                error:
                    "Unable to load Owner CRM contacts."

            });

        }

    }
);

// =========================================================
// SAFEPAY SUBSCRIPTION WEBHOOK
// =========================================================

async function processSafepayWebhookEvent(event) {

    try {

        const eventType =
            String(
                event?.type || ""
            ).trim();

        const data =
            event?.data || {};

        const reference =
            String(
                data?.reference || ""
            ).trim();

       const subscriptionId =
    String(
        data?.subscription_id ||
        data?.sub_id ||
        data?.id ||
        ""
    ).trim();

        const transactionId =
            String(
                data?.transaction_id ||
                ""
            ).trim();

               if (!reference) {

            console.error(
                "Safepay webhook has no reference:",
                event
            );

            throw new Error(
                "Safepay webhook is missing its checkout reference."
            );
        }

        console.log(
            "Processing Safepay subscription event:",
            {
                eventType,
                reference,
                subscriptionId,
                transactionId
            }
        );


        // =====================================================
        // SUBSCRIPTION CREATED
        // =====================================================

        if (
    eventType ===
    "subscription.payment.succeeded"
) {

            

    // -------------------------------------------------
    // STEP 1: CLAIM THE CHECKOUT SESSION
    // -------------------------------------------------
    //
    // Only a session currently marked "active" can
    // enter provisioning.
    //
    // This prevents duplicate Safepay webhooks from
    // purchasing the SignalWire number twice.
    // -------------------------------------------------

    const claimResponse =
        await fetch(
            `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
            `?reference=eq.${encodeURIComponent(reference)}` +
            `&status=eq.pending`,
            {
                method: "PATCH",

                headers: {
                    Authorization:
                        `Bearer ${SUPABASE_SECRET_KEY}`,

                    apikey:
                        SUPABASE_SECRET_KEY,

                    "Content-Type":
                        "application/json",

                    Prefer:
                        "return=representation"
                },

                body:
                    JSON.stringify({
                        status:
                            "provisioning",

                        safepay_subscription_id:
                            subscriptionId ||
                            undefined,

                        safepay_transaction_id:
                            transactionId ||
                            undefined,

                        last_event_type:
                            eventType,

                        updated_at:
                            new Date().toISOString()
                    })
            }
        );


    const claimedSessions =
        await claimResponse.json();

    if (!claimResponse.ok) {

        console.error(
            "❌ Could not claim Safepay checkout session:",
            claimedSessions
        );

        throw new Error(
            "Could not claim Safepay checkout session."
        );
    }


       // -------------------------------------------------
    // DUPLICATE WEBHOOK PROTECTION
    // -------------------------------------------------

    if (
        !Array.isArray(claimedSessions) ||
        claimedSessions.length === 0
    ) {

        const existingSessionResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
            `?reference=eq.${encodeURIComponent(reference)}` +
            `&select=status`,
            {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey: SUPABASE_SECRET_KEY
                }
            }
        );

        const existingSessions =
            await existingSessionResponse.json();

        if (!existingSessionResponse.ok) {
            throw new Error(
                "Could not verify existing Safepay checkout session status."
            );
        }

        if (
            !Array.isArray(existingSessions) ||
            existingSessions.length === 0
        ) {
            throw new Error(
                "Safepay checkout session was not found: " + reference
            );
        }

        const existingStatus =
            String(existingSessions[0]?.status || "").trim();

        if (
            existingStatus === "provisioned" ||
            existingStatus === "provisioning"
        ) {
            console.log(
                "Safepay duplicate safely ignored. Session status:",
                existingStatus,
                reference
            );

            return;
        }

        throw new Error(
            "Safepay checkout session is not claimable. Current status: " +
            (existingStatus || "unknown")
        );
    }


    const checkoutSession =
        claimedSessions[0];


    const userId =
        String(
            checkoutSession?.user_id ||
            ""
        ).trim();


    const reservedPhoneNumber =
        String(
            checkoutSession?.phone_number ||
            ""
        ).trim();


    const plan =
        String(
            checkoutSession?.plan ||
            "solo"
        ).trim();


    if (
        !userId ||
        !reservedPhoneNumber
    ) {

        console.error(
            "❌ Safepay checkout session is missing provisioning data:",
            {
                reference,
                userId,
                reservedPhoneNumber
            }
        );

        return;
    }


    console.log(
        "✅ Safepay checkout session claimed for provisioning:",
        {
            reference,
            userId,
            reservedPhoneNumber,
            plan
        }
    );


    // -------------------------------------------------
    // STEP 2: GET CUSTOMER EMAIL
    // -------------------------------------------------

    let customerEmail = "";

    try {

        const userResponse =
            await fetch(
                `${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(
                    userId
                )}`,
                {
                    method: "GET",

                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,

                        apikey:
                            SUPABASE_SECRET_KEY
                    }
                }
            );


        const userData =
            await userResponse.json();


        if (
            !userResponse.ok
        ) {

            console.error(
                "❌ Could not retrieve Dialeaze customer:",
                userData
            );

            throw new Error(
                "Unable to retrieve the customer's account."
            );
        }


        customerEmail =
            String(
                userData?.email ||
                ""
            ).trim();


        if (!customerEmail) {

            throw new Error(
                "Customer account does not contain an email address."
            );
        }

        } catch (emailError) {

        console.error(
            "❌ Customer email lookup failed:",
            emailError
        );

        throw emailError;
    }


    console.log(
        "📧 Dialeaze customer email found:",
        customerEmail
    );


    // -------------------------------------------------
    // STEP 3: VERIFY THE RESERVED NUMBER
    // -------------------------------------------------

    let reservedPhoneRow = null;

    try {

        const phoneResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/phone_numbers` +
                `?user_id=eq.${encodeURIComponent(userId)}` +
                `&phone_number=eq.${encodeURIComponent(
                    reservedPhoneNumber
                )}` +
                `&status=eq.reserved` +
                `&select=id,phone_number,status,reserved_until`,
                {
                    method: "GET",

                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,

                        apikey:
                            SUPABASE_SECRET_KEY
                    }
                }
            );


        const phoneRows =
            await phoneResponse.json();


        if (
            !phoneResponse.ok
        ) {

            console.error(
                "❌ Reserved phone lookup failed:",
                phoneRows
            );

            throw new Error(
                "Unable to verify the reserved phone number."
            );
        }


        if (
            !Array.isArray(phoneRows) ||
            phoneRows.length === 0
        ) {

            throw new Error(
                "The reserved Dialeaze phone number could not be found."
            );
        }


        reservedPhoneRow =
            phoneRows[0];


        } catch (phoneError) {

        console.error(
            "❌ Reserved phone verification failed:",
            phoneError
        );

        const failureStateResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
            `?reference=eq.${encodeURIComponent(reference)}`,
            {
                method: "PATCH",
                headers: {
                    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey: SUPABASE_SECRET_KEY,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    status: "provisioning_failed",
                    last_event_type: eventType,
                    updated_at: new Date().toISOString()
                })
            }
        );

        if (!failureStateResponse.ok) {
            console.error(
                "Could not save phone verification failure state:",
                await failureStateResponse.text()
            );
        }

        throw phoneError;
    }
    // -------------------------------------------------
    // SIGNALWIRE VARIABLES
    // -------------------------------------------------

    const signalWireAuth =
        Buffer.from(
            `${SIGNALWIRE_PROJECT_ID}:${SIGNALWIRE_API_TOKEN}`
        ).toString("base64");


    let purchasedSignalWireNumberId =
        null;

    let createdSignalWireSubscriberId =
        null;


    try {

        // =================================================
        // STEP 4: PURCHASE SIGNALWIRE PHONE NUMBER
        // =================================================

        console.log(
            "📞 Purchasing SignalWire phone number:",
            reservedPhoneNumber
        );


        const purchaseResponse =
            await fetch(
                `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/relay/rest/phone_numbers`,
                {
                    method: "POST",

                    headers: {
                        Authorization:
                            `Basic ${signalWireAuth}`,

                        "Content-Type":
                            "application/json",

                        Accept:
                            "application/json"
                    },

                    body:
                        JSON.stringify({
                            number:
                                reservedPhoneNumber
                        })
                }
            );


        const purchaseData =
            await purchaseResponse.json();


        if (
            !purchaseResponse.ok
        ) {

            console.error(
                "❌ SignalWire phone number purchase failed:",
                purchaseData
            );

            throw new Error(
                purchaseData?.message ||
                purchaseData?.error ||
                "SignalWire could not purchase the reserved phone number."
            );
        }


        purchasedSignalWireNumberId =
            purchaseData?.id ||
            null;


        if (
            !purchasedSignalWireNumberId
        ) {

            throw new Error(
                "SignalWire purchased the number but did not return a phone number ID."
            );
        }


        console.log(
            "✅ SignalWire phone number purchased:",
            {
                id:
                    purchasedSignalWireNumberId,

                number:
                    purchaseData?.number ||
                    reservedPhoneNumber
            }
        );
        // =================================================
        // SAVE SIGNALWIRE PHONE NUMBER ID TO DATABASE
        // =================================================

        const saveNumberIdResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
            `?reference=eq.${encodeURIComponent(reference)}` +
            `&status=eq.provisioning`,
            {
                method: "PATCH",
                headers: {
                    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey: SUPABASE_SECRET_KEY,
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                },
                body: JSON.stringify({
                    signalwire_number_id: purchasedSignalWireNumberId,
                    provisioning_step: "phone_number_purchased",
                    provisioning_started_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                })
            }
        );

        if (!saveNumberIdResponse.ok) {
            throw new Error(
                "Could not save SignalWire phone number ID: " +
                await saveNumberIdResponse.text()
            );
        }

        const savedNumberRows = await saveNumberIdResponse.json();

        if (
            !Array.isArray(savedNumberRows) ||
            savedNumberRows.length !== 1
        ) {
            throw new Error(
                "SignalWire phone number ID was not saved to exactly one checkout session."
            );
        }
// =====================================================
// STEP 4B: AUTOMATICALLY ASSIGN INBOUND CALL HANDLER
// =====================================================

console.log(
    "📞 Assigning Dialeaze inbound call handler:",
    purchasedSignalWireNumberId
);

const inboundHandlerResponse = await fetch(
    `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/relay/rest/phone_numbers/${encodeURIComponent(
        purchasedSignalWireNumberId
    )}`,
    {
        method: "PUT",

        headers: {
            Authorization:
                `Basic ${signalWireAuth}`,

            "Content-Type":
                "application/json",

            Accept:
                "application/json"
        },

        body:
            JSON.stringify({
                call_handler:
                    "relay_script",

                call_relay_script_url:
                    "https://dialeaze.onrender.com/api/signalwire/inbound-swml"
            })
    }
);

const inboundHandlerData =
    await inboundHandlerResponse.json();

if (!inboundHandlerResponse.ok) {

    console.error(
        "❌ Failed to assign Dialeaze inbound call handler:",
        inboundHandlerData
    );

    throw new Error(
        inboundHandlerData?.message ||
        inboundHandlerData?.error ||
        "SignalWire could not assign the Dialeaze inbound call handler."
    );
}

console.log(
    "✅ Dialeaze inbound call handler assigned automatically:",
    {
        phoneNumber:
            purchaseData?.number ||
            reservedPhoneNumber,

        phoneNumberId:
            purchasedSignalWireNumberId,

        handler:
            "https://dialeaze.onrender.com/api/signalwire/inbound-swml"
    }
);
        // =================================================
        // STEP 5: CREATE SIGNALWIRE SUBSCRIBER
        // =================================================

        console.log(
            "👤 Creating SignalWire Subscriber:",
            customerEmail
        );


        const subscriberResponse =
            await fetch(
                `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/fabric/resources/subscribers`,
                {
                    method: "POST",

                    headers: {
                        Authorization:
                            `Basic ${signalWireAuth}`,

                        "Content-Type":
                            "application/json",

                        Accept:
                            "application/json"
                    },

                    body:
                        JSON.stringify({
                            email:
                                customerEmail
                        })
                }
            );


        const subscriberData =
            await subscriberResponse.json();


        if (
            !subscriberResponse.ok
        ) {

            console.error(
                "❌ SignalWire Subscriber creation failed:",
                subscriberData
            );

            throw new Error(
                subscriberData?.message ||
                subscriberData?.error ||
                "SignalWire could not create the Subscriber."
            );
        }


        createdSignalWireSubscriberId =
            subscriberData?.subscriber?.id ||
            subscriberData?.subscriber_id ||
            subscriberData?.id ||
            null;


        if (
            !createdSignalWireSubscriberId
        ) {

            throw new Error(
                "SignalWire created the Subscriber but did not return its ID."
            );
        }


        console.log(
            "✅ SignalWire Subscriber created:",
            {
                subscriberId:
                    createdSignalWireSubscriberId
            }
        );

        // =================================================
        // SAVE SIGNALWIRE SUBSCRIBER ID TO DATABASE
        // =================================================

        const saveSubscriberResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
            `?reference=eq.${encodeURIComponent(reference)}` +
            `&status=eq.provisioning`,
            {
                method: "PATCH",
                headers: {
                    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey: SUPABASE_SECRET_KEY,
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                },
                body: JSON.stringify({
                    signalwire_subscriber_id: createdSignalWireSubscriberId,
                    provisioning_step: "subscriber_created",
                    updated_at: new Date().toISOString()
                })
            }
        );

        if (!saveSubscriberResponse.ok) {
            throw new Error(
                "Could not save SignalWire subscriber ID: " +
                await saveSubscriberResponse.text()
            );
        }

        const savedSubscriberRows =
            await saveSubscriberResponse.json();

        if (
            !Array.isArray(savedSubscriberRows) ||
            savedSubscriberRows.length !== 1
        ) {
            throw new Error(
                "SignalWire subscriber ID was not saved to exactly one checkout session."
            );
        }
        // =================================================
        // STEP 6: FINALIZE SAFEPAY PROVISIONING
        // =================================================

        const finalizeResponse =
            await fetch(
                `${SUPABASE_URL}/rest/v1/rpc/finalize_safepay_dialeaze_provisioning`,
                {
                    method: "POST",

                    headers: {
                        "Content-Type":
                            "application/json",

                        apikey:
                            SUPABASE_SECRET_KEY,

                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`
                    },

                    body:
                        JSON.stringify({
                            p_reference:
                                reference,

                            p_signalwire_number_id:
                                purchasedSignalWireNumberId,

                            p_signalwire_subscriber_id:
                                createdSignalWireSubscriberId
                        })
                }
            );


        const finalizeData =
            await finalizeResponse.json();


        if (
            !finalizeResponse.ok
        ) {

            console.error(
                "❌ Safepay provisioning RPC error:",
                finalizeData
            );

            throw new Error(
                finalizeData?.message ||
                finalizeData?.error ||
                "Unable to finalize Dialeaze provisioning."
            );
        }


        if (
            !finalizeData?.success
        ) {

            throw new Error(
                finalizeData?.error ||
                "Dialeaze provisioning could not be finalized."
            );
        }


        // =================================================
        // SUCCESS
        // =================================================

        console.log(
            "🎉 DIALEAZE SAFEPAY PROVISIONING COMPLETE:",
            {
                reference,
                userId,
                phoneNumber:
                    reservedPhoneNumber,

                subscriberId:
                    createdSignalWireSubscriberId,

                signalWireNumberId:
                    purchasedSignalWireNumberId
            }
        );


        return;


        } catch (provisioningError) {

        console.error(
            "❌ Dialeaze Safepay provisioning failed:",
            provisioningError
        );

        let rollbackComplete = true;
        // =================================================
        // VERIFY DATABASE STATE BEFORE SIGNALWIRE ROLLBACK
        // =================================================

        let currentSessionStatus = null;
let currentSessionRow = null;

        try {
            const verificationResponse = await fetch(
                `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
                `?reference=eq.${encodeURIComponent(reference)}` +
                `&select=status,signalwire_number_id,signalwire_subscriber_id`,
                {
                    method: "GET",
                    headers: {
                        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                        apikey: SUPABASE_SECRET_KEY
                    }
                }
            );

            if (!verificationResponse.ok) {
                throw new Error(
                    "Could not verify Safepay session before rollback: " +
                    await verificationResponse.text()
                );
            }

            const verificationRows =
                await verificationResponse.json();

            if (
                !Array.isArray(verificationRows) ||
                verificationRows.length !== 1
            ) {
                throw new Error(
                    "Safepay session is missing or ambiguous. Manual review required."
                );
            }

            currentSessionRow = verificationRows[0];

currentSessionStatus =
    String(currentSessionRow.status || "").trim();

        } catch (verificationError) {

            console.error(
                "⚠️ Database state verification failed. SignalWire rollback skipped:",
                reference,
                verificationError
            );

            throw verificationError;
        }

        if (currentSessionStatus === "provisioned") {

            console.warn(
                "⚠️ Database confirms provisioning already completed. SignalWire rollback skipped:",
                reference
            );

            return;
        }
// =================================================
// RESTORE SIGNALWIRE IDS FROM DATABASE
// =================================================

createdSignalWireSubscriberId =
    currentSessionRow.signalwire_subscriber_id ||
    createdSignalWireSubscriberId ||
    null;

purchasedSignalWireNumberId =
    currentSessionRow.signalwire_number_id ||
    purchasedSignalWireNumberId ||
    null;

console.log(
    "SignalWire rollback resource IDs:",
    {
        subscriberId: createdSignalWireSubscriberId,
        phoneNumberId: purchasedSignalWireNumberId
    }
);
        // =================================================
        // ROLLBACK SIGNALWIRE SUBSCRIBER
        // =================================================

        if (
            createdSignalWireSubscriberId
        ) {

            try {

                const deleteSubscriberResponse =
                    await fetch(
                        `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/fabric/resources/subscribers/${encodeURIComponent(
                            createdSignalWireSubscriberId
                        )}`,
                        {
                            method: "DELETE",

                            headers: {
                                Authorization:
                                    `Basic ${signalWireAuth}`,

                                Accept:
                                    "application/json"
                            }
                        }
                    );


                if (
                    deleteSubscriberResponse.ok ||
                    deleteSubscriberResponse.status === 204
                ) {

                    console.log(
                        "↩️ SignalWire Subscriber rolled back:",
                        createdSignalWireSubscriberId
                    );

                } else {

                    const rollbackData =
                        await deleteSubscriberResponse.text();

                    console.error(
                        "❌ Failed to roll back SignalWire Subscriber:",
                        rollbackData
                    );
                                        rollbackComplete = false;
                }

            } catch (rollbackError) {

                console.error(
                    "❌ Subscriber rollback exception:",
                    rollbackError
                );
                rollbackComplete = false;
            }
        }


        // =================================================
        // ROLLBACK SIGNALWIRE PHONE NUMBER
        // =================================================

        if (
            purchasedSignalWireNumberId
        ) {

            try {

                const releaseNumberResponse =
                    await fetch(
                        `https://${SIGNALWIRE_SPACE_NAME}.signalwire.com/api/relay/rest/phone_numbers/${encodeURIComponent(
                            purchasedSignalWireNumberId
                        )}`,
                        {
                            method: "DELETE",

                            headers: {
                                Authorization:
                                    `Basic ${signalWireAuth}`,

                                Accept:
                                    "application/json"
                            }
                        }
                    );


                if (
                    releaseNumberResponse.ok ||
                    releaseNumberResponse.status === 204
                ) {

                    console.log(
                        "↩️ SignalWire phone number rolled back:",
                        purchasedSignalWireNumberId
                    );

                } else {

                    const rollbackData =
                        await releaseNumberResponse.text();

                    console.error(
                        "❌ Failed to release SignalWire phone number:",
                        rollbackData
                    );
                                        rollbackComplete = false;
                }

            } catch (rollbackError) {

                console.error(
                    "❌ Phone number rollback exception:",
                    rollbackError
                );
                 rollbackComplete = false;
            }
        }


                // -------------------------------------------------
        // MARK THE SAFEPAY SESSION AS FAILED
        // -------------------------------------------------

        try {

            const failureStateResponse = await fetch(
                `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
                `?reference=eq.${encodeURIComponent(reference)}`,
                {
                    method: "PATCH",

                    headers: {
                        Authorization:
                            `Bearer ${SUPABASE_SECRET_KEY}`,

                        apikey:
                            SUPABASE_SECRET_KEY,

                        "Content-Type":
                            "application/json",

                        Prefer:
                            "return=minimal"
                    },

                   body: JSON.stringify({
    status: "provisioning_failed",

    provisioning_step: rollbackComplete
        ? "rollback_complete"
        : "rollback_incomplete",

    provisioning_error: String(
        provisioningError?.message || provisioningError
    ),

    last_event_type: eventType,

    signalwire_number_id: rollbackComplete
        ? null
        : purchasedSignalWireNumberId,

    signalwire_subscriber_id: rollbackComplete
        ? null
        : createdSignalWireSubscriberId,

    updated_at: new Date().toISOString()
})
                }
            );

            if (!failureStateResponse.ok) {
                throw new Error(
                    "Could not save provisioning failure state: " +
                    await failureStateResponse.text()
                );
            }

        } catch (stateError) {

            console.error(
                "❌ Failed to save provisioning failure state:",
                stateError
            );

            throw new Error(
                "Provisioning failed and its failure state could not be saved. " +
                String(stateError?.message || stateError)
            );
        }

        if (!rollbackComplete) {
            console.error(
                "⚠️ SignalWire rollback was incomplete. Manual review is required:",
                reference
            );
        }

                throw provisioningError;

    }

}

        // =====================================================
        // PAYMENT FAILED
        // =====================================================

        if (
            eventType ===
            "subscription.payment.failed"
        ) {

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
                    `?reference=eq.${encodeURIComponent(reference)}`,
                    {
                        method: "PATCH",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            "Content-Type":
                                "application/json",

                            Prefer:
                                "return=minimal"
                        },

                        body:
                            JSON.stringify({
                                status:
                                    "payment_failed",

                                last_event_type:
                                    eventType,

                                updated_at:
                                    new Date().toISOString()
                            })
                    }
                );

                       if (!response.ok) {
                throw new Error(
                    "Failed to save Safepay payment failure: " +
                    await response.text()
                );
            }

            console.log(
                "⚠️ Safepay subscription payment failed:",
                reference
            );

            return;
        }


        // =====================================================
        // SUBSCRIPTION CANCELLED
        // =====================================================

        if (
            eventType ===
            "subscription.cancelled"
        ) {

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/safepay_checkout_sessions` +
                    `?reference=eq.${encodeURIComponent(reference)}`,
                    {
                        method: "PATCH",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            "Content-Type":
                                "application/json",

                            Prefer:
                                "return=minimal"
                        },

                        body:
                            JSON.stringify({
                                status:
                                    "cancelled",

                                last_event_type:
                                    eventType,

                                updated_at:
                                    new Date().toISOString()
                            })
                    }
                );

                     if (!response.ok) {
                throw new Error(
                    "Failed to save Safepay cancellation: " +
                    await response.text()
                );
            }

            console.log(
                "Safepay subscription cancelled:",
                reference
            );

            return;
        }


                console.warn(
            "Unhandled Safepay event received:",
            eventType
        );

        throw new Error(
            "Unsupported Safepay webhook event type: " +
            String(eventType || "missing")
        );

        } catch (error) {

        console.error(
            "Safepay webhook processing error:",
            error
        );

        throw error;

    }
}



app.post(
    "/webhook/safepay",
    async (req, res) => {

        try {

           const signature =
    req.headers[
        "x-sfpy-signature"
    ];

const timestamp =
    req.headers[
        "x-sfpy-timestamp"
    ];

const rawBody =
    req.body;


            // =================================================
            // 1. VERIFY HMAC
            // =================================================

           const validSignature =
    verahJ91ZuNL8Y2px8iYciYeHN8sfSh5eXH8(
        process.env.SAFEPAY_WEBHOOK_SECRET,
        rawBody,
        signature
    );
            if (!validSignature) {

    console.warn(
        "❌ Invalid Safepay webhook signature."
    );

    console.warn(
        "SAFEPAy WEBHOOK DEBUG:",
        {
            hasSignature: Boolean(signature),
            signatureLength:
                String(signature || "").length,

            signaturePrefix:
                String(signature || "").substring(0, 12),

            hasTimestamp: Boolean(timestamp),
            timestampLength:
                String(timestamp || "").length,

            rawBodyIsBuffer:
                Buffer.isBuffer(rawBody),

            rawBodyLength:
                Buffer.isBuffer(rawBody)
                    ? rawBody.length
                    : 0,

            webhookSecretConfigured:
                Boolean(
                    process.env.SAFEPAY_WEBHOOK_SECRET
                ),

            webhookSecretLength:
                String(
                    process.env.SAFEPAY_WEBHOOK_SECRET || ""
                ).length
        }
    );

    return res
        .status(401)
        .send(
            "Invalid signature"
        );
}
console.log("========== SAFEPAY WEBHOOK PASSED SIGNATURE ==========");
console.log("Safepay signature verification passed.");
console.log("Raw body is Buffer:", Buffer.isBuffer(req.body));
console.log(
    "Raw body length:",
    Buffer.isBuffer(req.body) ? req.body.length : "N/A"
);

let safepayEvent;

try {
    safepayEvent = JSON.parse(
        req.body.toString("utf8")
    );

    console.log(
        "Safepay webhook JSON parsed successfully."
    );

    console.log(
        "Safepay Event ID:",
        safepayEvent?.id
    );

    console.log(
        "Safepay Event Type:",
        safepayEvent?.type
    );

} catch (parseError) {

    console.error(
        "❌ SAFEPAY WEBHOOK JSON PARSE ERROR:",
        parseError?.message || parseError
    );

    return res.status(400).json({
        success: false,
        error: "Invalid Safepay webhook JSON."
    });
}

console.log(
    "Safepay webhook event received:",
    JSON.stringify(
        safepayEvent,
        null,
        2
    )
);

console.log(
    "========== SAFEPAY WEBHOOK CONTINUING =========="
);
            // =================================================
            // 2. PARSE EVENT
            // =================================================

            let event;

            try {

                event =
                    JSON.parse(
                        rawBody.toString("utf8")
                    );

            } catch (parseError) {

                console.error(
                    "❌ Invalid Safepay webhook JSON:",
                    parseError
                );

                return res
                    .status(400)
                    .send(
                        "Invalid JSON"
                    );
            }


      const eventId =
    String(
        event?.token ||
        event?.id ||
        ""
    ).trim();
            const eventType =
                String(
                    event?.type || ""
                ).trim();


            if (!eventId) {

                return res
                    .status(400)
                    .send(
                        "Missing event ID"
                    );
            }


            // =================================================
            // 3. DEDUPLICATE + STORE RAW EVENT
            // =================================================

            const eventInsertResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/safepay_webhook_events`,
                    {
                        method: "POST",

                        headers: {
                            Authorization:
                                `Bearer ${SUPABASE_SECRET_KEY}`,

                            apikey:
                                SUPABASE_SECRET_KEY,

                            "Content-Type":
                                "application/json",

                            Prefer:
                                "return=minimal"
                        },

                        body:
                            JSON.stringify({
                                event_id:
                                    eventId,

                                event_type:
                                    eventType,

                                payload:
                                    event,

                                processed:
                                    false
                            })
                    }
                );


            // =================================================
// DUPLICATE WEBHOOK EVENT — CHECK EXISTING STATE
// =================================================

if (eventInsertResponse.status === 409) {

    try {

        const existingEventResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/safepay_webhook_events` +
            `?event_id=eq.${encodeURIComponent(eventId)}` +
            `&select=event_id,processed,processing_status,attempts`,
            {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                    apikey: SUPABASE_SECRET_KEY
                }
            }
        );

        if (!existingEventResponse.ok) {
            throw new Error(
                "Could not inspect existing webhook event: " +
                await existingEventResponse.text()
            );
        }

        const existingEvents =
            await existingEventResponse.json();

        if (
            !Array.isArray(existingEvents) ||
            existingEvents.length !== 1
        ) {
            throw new Error(
                "Existing webhook event is missing or ambiguous."
            );
        }

        const existingEvent = existingEvents[0];

        const existingStatus = String(
            existingEvent.processing_status || ""
        ).trim();

        if (
            existingEvent.processed === true ||
            existingStatus === "completed"
        ) {

            console.log(
                "Safepay duplicate already completed:",
                eventId
            );

            return res.status(200).send("Already processed");
        }

        if (existingStatus === "processing") {

            console.log(
                "Safepay duplicate currently processing:",
                eventId
            );

            return res.status(200).send("Processing");
        }

        console.warn(
            "Safepay duplicate requires recovery:",
            {
                eventId,
                status: existingStatus,
                attempts: existingEvent.attempts
            }
        );

        return res
            .status(503)
            .send("Webhook requires recovery");

    } catch (duplicateError) {

        console.error(
            "Safepay duplicate event verification failed:",
            eventId,
            duplicateError
        );

        return res
            .status(500)
            .send("Could not verify duplicate event");
    }
}


            if (
                !eventInsertResponse.ok
            ) {

                console.error(
                    "❌ Could not store Safepay webhook:",
                    eventInsertResponse.status,
                    await eventInsertResponse.text()
                );

                return res
                    .status(500)
                    .send(
                        "Webhook storage failed"
                    );
            }


            // =================================================
            // 4. ACK SAFEPAY IMMEDIATELY
            // =================================================

            res
                .status(200)
                .send("OK");


            // =================================================
            // 5. PROCESS AFTER ACK
            // =================================================

                       setImmediate(async () => {

    const eventUrl =
        `${SUPABASE_URL}/rest/v1/safepay_webhook_events` +
        `?event_id=eq.${encodeURIComponent(eventId)}`;

    const headers = {
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        apikey: SUPABASE_SECRET_KEY,
        "Content-Type": "application/json",
        Prefer: "return=representation"
    };

    try {

        // =========================================
        // 1. ATOMICALLY CLAIM THE WEBHOOK EVENT
        // =========================================

        const claimResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/rpc/claim_safepay_webhook_event`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({
                    p_event_id: eventId
                })
            }
        );

        if (!claimResponse.ok) {
            throw new Error(
                "Webhook claim failed: " +
                await claimResponse.text()
            );
        }

        const claimedEvents = await claimResponse.json();

        if (
            !Array.isArray(claimedEvents) ||
            claimedEvents.length !== 1
        ) {
            console.log(
                "Safepay event was not claimed; skipping:",
                eventId
            );

            return;
        }

        const claimedEvent = claimedEvents[0];

        console.log(
            "Safepay event claimed:",
            eventId,
            "Attempt:",
            claimedEvent.attempts
        );

        // =========================================
        // 2. PROCESS THE CLAIMED EVENT
        // =========================================

        await processSafepayWebhookEvent(
            claimedEvent.payload
        );

        // =========================================
        // 3. MARK EVENT COMPLETED
        // =========================================

        const successResponse = await fetch(
            eventUrl,
            {
                method: "PATCH",
                headers,
                body: JSON.stringify({
                    processed: true,
                    processing_status: "completed",
                    processed_at: new Date().toISOString(),
                    last_error: null,
                    next_retry_at: null,
                    updated_at: new Date().toISOString()
                })
            }
        );

        if (!successResponse.ok) {
            throw new Error(
                "Could not mark webhook completed: " +
                await successResponse.text()
            );
        }

        console.log(
            "Safepay webhook completed:",
            eventId
        );

    } catch (error) {

        console.error(
            "Safepay webhook processing failed:",
            eventId,
            error
        );

        // =========================================
        // 4. SAVE FAILURE STATE
        // =========================================

        try {

            const failureResponse = await fetch(
                eventUrl +
                "&processing_status=eq.processing&processed=eq.false",
                {
                    method: "PATCH",
                    headers,
                    body: JSON.stringify({
                        processing_status: "failed",
                        last_error: String(
                            error?.message || error
                        ).slice(0, 2000),
                        next_retry_at: null,
                        updated_at: new Date().toISOString()
                    })
                }
            );

            if (!failureResponse.ok) {
                console.error(
                    "Could not save Safepay failure state:",
                    await failureResponse.text()
                );
            }

        } catch (stateError) {

            console.error(
                "Could not update Safepay event failure state:",
                stateError
            );

        }

    }

});

        } catch (error) {

            console.error(
                "Safepay webhook endpoint error:",
                error
            );

            if (!res.headersSent) {

                return res
                    .status(500)
                    .send(
                        "Webhook error"
                    );
            }

        }

    }
);



/* =========================================================
   DIALEAZE OWNER DASHBOARD — CUSTOMER USAGE
   Platform owner only; read-only endpoint.
   ========================================================= */

app.get("/api/owner/dashboard/customers", async (req, res) => {
    try {
        const access = await requirePlatformOwner(req);

        if (!access.success) {
            return res.status(access.status).json({
                success: false,
                error: access.error
            });
        }

        // Read customer profiles using the server-side key.
        const headers = {
            Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
            apikey: SUPABASE_SECRET_KEY,
            Accept: "application/json"
        };

        async function fetchAllRows(table, select, orderBy) {
            const rows = [];
            const pageSize = 1000;
            let offset = 0;

            while (true) {
                let url =
                    `${SUPABASE_URL}/rest/v1/${table}` +
                    `?select=${encodeURIComponent(select)}`;

                if (orderBy) {
                    url += `&order=${encodeURIComponent(orderBy)}`;
                }

                url += `&limit=${pageSize}&offset=${offset}`;

                const response = await fetch(url, {
                    method: "GET",
                    headers
                });

                const data = await response.json();

                if (!response.ok) {
                    throw new Error(
                        `Unable to read ${table}: ` +
                        (data?.message || response.status)
                    );
                }

                if (!Array.isArray(data)) {
                    throw new Error(`Unexpected ${table} response.`);
                }

                rows.push(...data);

                if (data.length < pageSize) {
                    break;
                }

                offset += pageSize;
            }

            return rows;
        }

        const [profiles, calls, messages, phoneNumbers] =
            await Promise.all([
                fetchAllRows(
                    "profiles",
                    "id,full_name,email,subscription_plan,subscription_status",
                    "id.asc"
                ),
                fetchAllRows(
    "call_history",
    "user_id,direction,status,duration,started_at,connected_at,ended_at,created_at",
    "created_at.desc"
),
                fetchAllRows(
                    "messages",
                    "user_id,direction,created_at",
                    "created_at.desc"
                ),
                fetchAllRows(
                    "phone_numbers",
                    "user_id,phone_number,status",
                    "phone_number.asc"
                )
            ]);

        // Use UTC consistently for this initial API version.
        const now = new Date();
        const todayStart = new Date(Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate()
        ));
        const yesterdayStart = new Date(
            todayStart.getTime() - 24 * 60 * 60 * 1000
        );
        const monthStart = new Date(Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            1
        ));

        function inRange(value, start, end) {
            const time = Date.parse(value || "");
            return Number.isFinite(time) &&
                time >= start.getTime() &&
                time < end.getTime();
        }

        const customers = profiles.map(profile => {
            const userCalls = calls.filter(
                row => row.user_id === profile.id
            );
            const userMessages = messages.filter(
                row => row.user_id === profile.id
            );
            const assignedNumbers = phoneNumbers.filter(
                row =>
                    row.user_id === profile.id &&
                    row.status === "assigned"
            );

            
function callStats(rows) {
    let totalSeconds = 0;

    const answeredRows = rows.filter(row => {
        const status = String(row.status || "").toLowerCase();

        return (
            row.connected_at ||
            ["completed", "answered", "connected"].includes(status)
        );
    });

    for (const row of answeredRows) {
        const connected = Date.parse(row.connected_at || "");
        const ended = Date.parse(row.ended_at || "");

        if (
            Number.isFinite(connected) &&
            Number.isFinite(ended) &&
            ended >= connected
        ) {
            totalSeconds += (ended - connected) / 1000;
        } else {
            totalSeconds += Math.max(0, Number(row.duration) || 0);
        }
    }

    return {
        calls: rows.length,
        answered: answeredRows.length,
        minutes: Math.round((totalSeconds / 60) * 100) / 100
    };
}


            const todayCalls = userCalls.filter(
                row => inRange(row.created_at, todayStart, now)
            );
            const yesterdayCalls = userCalls.filter(
                row => inRange(row.created_at, yesterdayStart, todayStart)
            );
            const monthCalls = userCalls.filter(
                row => inRange(row.created_at, monthStart, now)
            );

            return {
                id: profile.id,
                name: profile.full_name || "",
                email: profile.email || "",
                plan: profile.subscription_plan || "",
                subscriptionStatus: profile.subscription_status || "",
                phoneNumbers: assignedNumbers.map(
                    row => row.phone_number
                ),
                calls: {
                    today: callStats(todayCalls),
                    yesterday: callStats(yesterdayCalls),
                    thisMonth: callStats(monthCalls),
                    allTime: callStats(userCalls)
                },
                messages: {
                    sent: userMessages.filter(
                        row => String(row.direction || "").toLowerCase() === "outbound"
                    ).length,
                    received: userMessages.filter(
                        row => String(row.direction || "").toLowerCase() === "inbound"
                    ).length,
                    allTime: userMessages.length
                }
            };
        });

        return res.json({
            success: true,
            generatedAt: now.toISOString(),
            timezone: "UTC",
            customerCount: customers.length,
            customers
        });

    } catch (error) {
        console.error("Owner dashboard customers error:", error);

        return res.status(500).json({
            success: false,
            error: "Unable to load owner dashboard customer data."
        });
    }
});

// =========================================================
// FRONTEND FALLBACK
// =========================================================

app.use((req, res) => {
    res.sendFile(
        path.join(
            __dirname,
            "public",
            "index.html"
        )
    );
});

// =========================================================
// START SERVER
// =========================================================
  r2Recordings.startRecordingCleanupSchedule(
      SUPABASE_URL,
      SUPABASE_SECRET_KEY
  );

  app.listen(PORT, () => {

    console.log("");
    console.log("==========================================");
    console.log("       DIALEAZE DIALER SERVER");
    console.log("==========================================");
    console.log(`Server running on port ${PORT}`);
    console.log(`Local URL: http://localhost:${PORT}`);
    console.log("");

});
