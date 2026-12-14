import "dotenv/config";
import { createServer } from "node:http";
import { resolve } from "node:path";
import express from "express";
import nodemailer from "nodemailer";
const app = express();
const rateLimit = new Map();
const allowedInterests = new Set([
    "Healthcare consulting",
    "Healthcare staffing",
    "Workforce strategy",
    "Process improvement",
    "Career opportunities",
    "Other enquiry",
]);
const rateLimitWindowMs = 15 * 60 * 1000;
const maxRequestsPerWindow = 5;
const maxRateLimitEntries = 10_000;
app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS);
if (Number.isInteger(trustProxyHops) && trustProxyHops > 0) {
    app.set("trust proxy", trustProxyHops);
}
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimit) {
        if (entry.resetAt <= now)
            rateLimit.delete(key);
    }
}, rateLimitWindowMs).unref();
app.post("/api/contact", async (request, response) => {
    const ip = request.ip || request.socket.remoteAddress || "unknown";
    const now = Date.now();
    const entry = rateLimit.get(ip);
    if (!entry && rateLimit.size >= maxRateLimitEntries) {
        for (const [key, existingEntry] of rateLimit) {
            if (existingEntry.resetAt <= now)
                rateLimit.delete(key);
        }
        if (rateLimit.size >= maxRateLimitEntries) {
            response.status(503).json({
                success: false,
                message: "The enquiry service is busy. Please try again later.",
            });
            return;
        }
    }
    if (entry && entry.resetAt > now && entry.count >= maxRequestsPerWindow) {
        response.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
        response.status(429).json({
            success: false,
            message: "Too many enquiries were sent. Please wait a few minutes.",
        });
        return;
    }
    if (entry && entry.resetAt > now) {
        entry.count += 1;
    }
    else {
        rateLimit.set(ip, { count: 1, resetAt: now + rateLimitWindowMs });
    }
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const readText = (value) => typeof value === "string" ? value.trim() : "";
    const firstName = readText(body.firstName);
    const lastName = readText(body.lastName);
    const email = readText(body.email);
    const organization = readText(body.organization);
    const interest = readText(body.interest);
    const message = readText(body.message);
    if (readText(body.website)) {
        response.status(400).json({
            success: false,
            message: "The enquiry could not be submitted. Please try again.",
        });
        return;
    }
    if (!firstName ||
        firstName.length > 100 ||
        !lastName ||
        lastName.length > 100 ||
        !email ||
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        organization.length > 200 ||
        !allowedInterests.has(interest) ||
        !message ||
        message.length > 5000) {
        response.status(400).json({
            success: false,
            message: "Please check your details and try again.",
        });
        return;
    }
    const requiredSettings = [
        "SMTP_HOST",
        "SMTP_PORT",
        "SMTP_USER",
        "SMTP_PASS",
        "CONTACT_TO",
    ];
    const missingSettings = requiredSettings.filter((setting) => !process.env[setting]?.trim());
    const port = Number(process.env.SMTP_PORT);
    const invalidPort = !Number.isInteger(port) || port < 1 || port > 65535;
    if (missingSettings.length || invalidPort) {
        response.status(503).json({
            success: false,
            message: "Email delivery is not configured yet. Please try again later or contact us by email.",
        });
        console.error("Email delivery is not configured", {
            missingSettings,
            invalidPort,
        });
        return;
    }
    const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: process.env.SMTP_SECURE?.toLowerCase() === "true",
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS,
        },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
    });
    try {
        await transporter.sendMail({
            from: process.env.CONTACT_FROM?.trim() || process.env.SMTP_USER,
            to: process.env.CONTACT_TO,
            replyTo: email,
            subject: "New enquiry from Velascend Healthcare website",
            text: [
                `Name: ${firstName} ${lastName}`,
                `Email: ${email}`,
                `Organization: ${organization || "Not provided"}`,
                `Interested in: ${interest}`,
                "",
                "Message:",
                message,
            ].join("\n"),
        });
        response.json({ success: true });
    }
    catch (error) {
        console.error("Email delivery failed", {
            name: error instanceof Error ? error.name : "UnknownError",
            code: typeof error === "object" &&
                error !== null &&
                "code" in error &&
                typeof error.code === "string"
                ? error.code
                : undefined,
        });
        response.status(502).json({
            success: false,
            message: "We could not send your enquiry right now. Please try again later or contact us by email.",
        });
    }
    finally {
        transporter.close();
    }
});
app.use("/api", (_request, response) => {
    response.status(404).json({
        success: false,
        message: "The requested service is unavailable.",
    });
});
const handleRequestError = (error, _request, response, next) => {
    if (typeof error === "object" &&
        error !== null &&
        "type" in error &&
        error.type === "entity.parse.failed") {
        response.status(400).json({
            success: false,
            message: "The enquiry could not be read. Please check the form and try again.",
        });
        return;
    }
    if (typeof error === "object" &&
        error !== null &&
        "type" in error &&
        error.type === "entity.too.large") {
        response.status(413).json({
            success: false,
            message: "The enquiry is too large. Please shorten your message and try again.",
        });
        return;
    }
    if (response.headersSent) {
        next(error);
        return;
    }
    console.error("Unhandled email API request error", {
        name: error instanceof Error ? error.name : "UnknownError",
    });
    response.status(500).json({
        success: false,
        message: "The enquiry could not be processed. Please try again later.",
    });
};
app.use(handleRequestError);
const isProduction = process.env.NODE_ENV === "production";
if (isProduction) {
    const webRoot = resolve(process.cwd(), "dist");
    app.use(express.static(webRoot));
    app.get("/{*path}", (_request, response) => {
        response.sendFile(resolve(webRoot, "index.html"));
    });
}
else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
        appType: "spa",
        server: { middlewareMode: true },
    });
    app.use(vite.middlewares);
}
const server = createServer(app);
const port = Number(process.env.PORT) || 3000;
server.listen(port, () => {
    console.info(`Velascend Healthcare server listening on port ${port}`);
});
