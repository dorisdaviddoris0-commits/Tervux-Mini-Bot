import { default as makeWASocket, DisconnectReason, useMultiFileAuthState, Browsers, delay } from "@whiskeysockets/baileys";
import pino from "pino";
import { join } from "path";
import { rmSync, mkdirSync, existsSync, readFileSync } from "fs";
import { randomBytes } from "crypto";
import { emitUpdate, getIO } from "./socketService.js";

// Temp storage for active pairing sessions
const activePairingSessions = new Map();

/**
 * Generate a unique Session ID
 */
const generateSessionId = () => {
    return "Tervux-" + randomBytes(4).toString("hex").toUpperCase();
};

/**
 * Start a pairing session
 * @param {string} phoneNumber - User's phone number (optional for QR)
 * @param {string} method - "qr" or "code"
 * @param {string} socketId - Socket.IO client ID for targeted updates
 */
export const startPairing = async (phoneNumber, method = "qr", socketId) => {
    console.log(`🔌 Requesting pairing for ${phoneNumber} (${method}) via socketId: ${socketId}`);

    try {
        const sessionId = generateSessionId();
        const sessionDir = join(process.cwd(), "sessions", sessionId);

        if (existsSync(sessionDir)) {
            rmSync(sessionDir, { recursive: true, force: true });
        }
        mkdirSync(sessionDir, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        let pairRetries = 0;
        const maxPairRetries = 2;

        const initializeSocket = async () => {
            console.log(`🔌 [${sessionId}] Initializing socket... (Attempt ${pairRetries + 1})`);

            const sock = makeWASocket({
                logger: pino({ level: "silent" }),
                auth: state,
                browser: Browsers.ubuntu("Chrome"),
                printQRInTerminal: false,
                markOnlineOnConnect: false,
                generateHighQualityLinkPreview: false,
                syncFullHistory: false,
                connectTimeoutMs: 60000,
                defaultQueryTimeoutMs: 0,
                keepAliveIntervalMs: 10000
            });

            // Store session ref
            activePairingSessions.set(sessionId, { sock, socketId, phone: phoneNumber });

            // Handle Pairing Code
            if (method === "code" && phoneNumber) {
                (async () => {
                    try {
                        console.log(`[${sessionId}] Initiating pairing code request chain...`);
                        let attempts = 0;
                        const maxAttempts = 5;
                        let success = false;

                        // Backoff delays specifically for 405 (Method Not Allowed) responses
                        const methodNotAllowedBackoff = [2000, 4000, 8000];
                        let methodNotAllowedRetries = 0;

                        while (attempts < maxAttempts && !success) {
                            attempts++;
                            try {
                                const waitTime = attempts === 1 ? 6000 : 3000;
                                await delay(waitTime);

                                if (!sock.authState.creds.me && !sock.authState.creds.registered) {
                                    console.log(`[${sessionId}] Requesting pairing code (Attempt ${attempts})...`);
                                    console.log(`[${sessionId}] HTTP method: POST -> https://web.whatsapp.com (via Baileys requestPairingCode)`);

                                    let code;
                                    try {
                                        code = await sock.requestPairingCode(phoneNumber.replace(/\D/g, ""));
                                    } catch (pairErr) {
                                        // Enhanced diagnostics for the raw pairing code request failure
                                        console.error(`[${sessionId}] ❌ requestPairingCode threw an error.`);
                                        console.error(`[${sessionId}] error.statusCode:`, pairErr?.output?.statusCode ?? pairErr?.statusCode);
                                        console.error(`[${sessionId}] error.message:`, pairErr?.message);
                                        console.error(`[${sessionId}] error.output:`, JSON.stringify(pairErr?.output));
                                        console.error(`[${sessionId}] Full error object:`, pairErr);

                                        const statusCode = pairErr?.output?.statusCode ?? pairErr?.statusCode;

                                        if (statusCode === 405) {
                                            console.error(`[${sessionId}] ⚠️  Received HTTP 405 (Method Not Allowed) from WhatsApp's pairing endpoint. This usually indicates a Baileys library/API mismatch rather than an issue with the phone number.`);

                                            if (methodNotAllowedRetries < methodNotAllowedBackoff.length) {
                                                const backoffDelay = methodNotAllowedBackoff[methodNotAllowedRetries];
                                                methodNotAllowedRetries++;
                                                console.warn(`[${sessionId}] 🔄 Retrying pairing code request after 405 (retry ${methodNotAllowedRetries}/${methodNotAllowedBackoff.length}), waiting ${backoffDelay}ms...`);
                                                await delay(backoffDelay);
                                                attempts--; // Don't count 405 retries against the main attempt budget
                                                continue;
                                            } else {
                                                const err405 = new Error("WhatsApp API error (405). Please try again in 30 seconds or use QR code method instead.");
                                                err405.output = pairErr?.output;
                                                err405.statusCode = 405;
                                                throw err405;
                                            }
                                        }

                                        throw pairErr;
                                    }

                                    console.log(`[${sessionId}] ✅ Pairing Code Generated: ${code}`);
                                    emitUpdateToSocket(socketId, "pairing_code", { code, sessionId });
                                    success = true;
                                } else {
                                    success = true;
                                }
                            } catch (e) {
                                const isTransient = e.message?.includes("Connection Closed") || e.output?.statusCode === 428;
                                console.warn(`[${sessionId}] Pairing code attempt ${attempts} failed: ${e.message}`);
                                if (attempts >= maxAttempts || !isTransient) throw e;
                                await delay(4000);
                            }
                        }
                    } catch (error) {
                        const statusCode = error?.output?.statusCode ?? error?.statusCode;
                        console.error(`[${sessionId}] ❌ Permanent failure generating pairing code:`);
                        console.error(`[${sessionId}] error.statusCode:`, statusCode);
                        console.error(`[${sessionId}] error.message:`, error?.message);
                        console.error(`[${sessionId}] error.output:`, JSON.stringify(error?.output));
                        console.error(`[${sessionId}] Full error object:`, error);

                        let userMessage = "Neural Link Failed: Connection was closed by WhatsApp. Please ensure your number is correct and try again.";
                        if (statusCode === 405) {
                            userMessage = "WhatsApp API error (405). Please try again in 30 seconds or use QR code method instead.";
                        }

                        emitUpdateToSocket(socketId, "pairing_error", {
                            error: userMessage,
                            sessionId,
                            statusCode
                        });
                    }
                })();
            }

            const safeSaveCreds = async () => {
                try {
                    if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });
                    await saveCreds();
                } catch (e) {
                    console.warn(`[${sessionId}] saveCreds failed: ${e.message}`);
                }
            };

            sock.ev.on("creds.update", safeSaveCreds);

            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, qr } = update;

                if (qr && method === "qr") {
                    console.log(`[${sessionId}] QR Generated`);
                    emitUpdateToSocket(socketId, "qr_update", { qr, sessionId });
                }

                if (connection === "open") {
                    console.log(`✅ [${sessionId}] Connected Successfully!`);
                    await delay(2000);

                    let sessionData = "";
                    try {
                        const credsPath = join(sessionDir, "creds.json");
                        const creds = JSON.parse(readFileSync(credsPath).toString());
                        const expiresAt = Date.now() + (24 * 60 * 60 * 1000);
                        sessionData = "Tervux-" + Buffer.from(JSON.stringify({ creds, expiresAt })).toString("base64");
                    } catch (e) {
                        console.error(`[${sessionId}] Failed to read creds:`, e);
                    }

                    try {
                        const userJid = sock.user.id.split(":")[0] + "@s.whatsapp.net";
                        const messageText = sessionData;
                        await sock.sendMessage(userJid, { text: messageText });
                        console.log(`[${sessionId}] Session ID sent to user DM: ${userJid}`);
                    } catch (msgErr) {
                        console.error(`[${sessionId}] Failed to send DM:`, msgErr);
                    }

                    emitUpdateToSocket(socketId, "pairing_success", {
                        sessionId,
                        message: "Pairing Successful! Check your WhatsApp DM for the Session ID."
                    });

                    await delay(5000);
                    sock.end();
                    activePairingSessions.delete(sessionId);
                    if (existsSync(sessionDir)) {
                        rmSync(sessionDir, { recursive: true, force: true });
                    }
                }

                if (connection === "close") {
                    const code = lastDisconnect?.error?.output?.statusCode;
                    const reason = lastDisconnect?.error?.message || "Unknown Error";

                    console.warn(`[${sessionId}] Connection closed: ${code} - ${reason}`);

                    if (code === 515 && pairRetries < maxPairRetries) {
                        pairRetries++;
                        console.log(`[${sessionId}] 🔄 Socket Stream Error (515), auto-restarting...`);
                        await delay(3000);
                        return initializeSocket();
                    }

                    let errorMessage = "Connection Closed (Reason: " + code + ")";
                    if (code === DisconnectReason.loggedOut) errorMessage = "Device logged out/disconnected.";
                    else if (code === DisconnectReason.connectionClosed) errorMessage = "Connection was closed by server. Try again.";
                    else if (code === DisconnectReason.connectionLost) errorMessage = "Network link lost. Check your internet.";
                    else if (code === DisconnectReason.timedOut) errorMessage = "Connection timed out. Please retry.";
                    else if (code === 401) errorMessage = "Unauthorized. Please scan a fresh code.";
                    else if (code === 408) errorMessage = "Uplink Request Timed Out (408). Check your signal.";
                    else if (code === 515) errorMessage = "Stream Error (515). The server detected a conflict. Retrying terminal advised.";

                    emitUpdateToSocket(socketId, "pairing_error", {
                        error: errorMessage,
                        sessionId,
                        statusCode: code
                    });

                    activePairingSessions.delete(sessionId);
                    rmSync(sessionDir, { recursive: true, force: true });
                }
            });

            return sock;
        };

        await initializeSocket();

        // Cleanup timeout
        setTimeout(() => {
            if (activePairingSessions.has(sessionId)) {
                console.log(`[${sessionId}] Session timed out (120s cleanup reached)`);
                const session = activePairingSessions.get(sessionId);
                session?.sock?.end();
                activePairingSessions.delete(sessionId);
                if (existsSync(sessionDir)) {
                    rmSync(sessionDir, { recursive: true, force: true });
                }
            }
        }, 120 * 1000);

        return { sessionId };

    } catch (error) {
        console.error("Critical Error in startPairing:", error);
        throw new Error(`Pairing Initialization Failed: ${error.message}`);
    }
};

const emitUpdateToSocket = (socketId, event, data) => {
    try {
        const io = getIO();
        io.emit(event, data);
        console.log(`📡 BROADCAST_EMIT: ${event} -> Data:`, JSON.stringify(data));
        if (socketId) {
            console.log(`📡 (Target was: ${socketId})`);
        }
    } catch (e) {
        console.error("Socket emit error:", e.message);
    }
};
