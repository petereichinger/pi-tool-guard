import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const APPROVAL_ENDPOINT = "PI_TOOL_GUARD_APPROVAL_ENDPOINT";
export const APPROVAL_TOKEN = "PI_TOOL_GUARD_APPROVAL_TOKEN";
const VERSION = 1;
const MAX_FRAME = 8 * 1024 * 1024;
const CONNECT_TIMEOUT = 5000;

export type ApprovalReply = { decision: "allow" } | { decision: "deny" | "error"; reason: string };
type Handler = (payload: unknown, signal: AbortSignal) => Promise<ApprovalReply>;
type Message = Record<string, unknown>;

function frames(socket: Socket, receive: (message: Message) => void) {
	let chunks: Buffer[] = [];
	let size = 0;
	socket.on("data", (chunk: Buffer) => {
		for (let start = 0; start < chunk.length && !socket.destroyed;) {
			const end = chunk.indexOf(10, start);
			const part = chunk.subarray(start, end === -1 ? chunk.length : end);
			size += part.length;
			if (size > MAX_FRAME) { socket.destroy(); return; }
			chunks.push(part);
			if (end === -1) return;
			try {
				const message: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
				if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid frame");
				chunks = [];
				size = 0;
				receive(message as Message);
			} catch { socket.destroy(); }
			start = end + 1;
		}
	});
}

function send(socket: Socket, message: Message) {
	const line = JSON.stringify(message);
	if (socket.destroyed || Buffer.byteLength(line) > MAX_FRAME) throw new Error("Approval message could not be sent");
	socket.write(`${line}\n`);
}

export function approvalError(reason: string): ApprovalReply {
	return { decision: "error", reason: `Tool Guard parent approval: ${reason}` };
}

export async function listenForApprovals(handler: Handler) {
	const token = randomBytes(32).toString("hex");
	const folder = process.platform === "win32" ? undefined : await mkdtemp(join(tmpdir(), "pi-guard-"));
	const endpoint = folder ? join(folder, "approval.sock") : `\\\\.\\pipe\\pi-tool-guard-${randomUUID()}`;
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.unref();
		let authenticated = false;
		const requests = new Map<string, AbortController>();
		const timer = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => {
			clearTimeout(timer);
			for (const controller of requests.values()) controller.abort();
			sockets.delete(socket);
		});
		frames(socket, (message) => {
			if (!authenticated) {
				if (message.type !== "hello" || message.version !== VERSION || typeof message.token !== "string" ||
					!/^[0-9a-f]{64}$/.test(message.token) || !timingSafeEqual(Buffer.from(message.token, "hex"), Buffer.from(token, "hex"))) {
					socket.destroy();
					return;
				}
				authenticated = true;
				clearTimeout(timer);
				send(socket, { type: "ready", version: VERSION });
				return;
			}
			const { id } = message;
			if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) { socket.destroy(); return; }
			if (message.type === "cancel") { requests.get(id)?.abort(); return; }
			if (message.type !== "request" || requests.has(id) || requests.size >= 64) { socket.destroy(); return; }
			const controller = new AbortController();
			requests.set(id, controller);
			void Promise.resolve().then(() => handler(message.payload, controller.signal)).catch(() => approvalError("parent could not authorize the request"))
				.then((reply) => {
					requests.delete(id);
					if (!controller.signal.aborted && !socket.destroyed) {
						try { send(socket, { type: "reply", id, ...reply }); } catch { socket.destroy(); }
					}
				});
		});
	});
	try {
		await new Promise<void>((ready, reject) => {
			server.once("error", reject);
			server.listen(endpoint, () => { server.off("error", reject); ready(); });
		});
	} catch (error) {
		if (folder) await rm(folder, { recursive: true, force: true });
		throw error;
	}
	let closing: Promise<void> | undefined;
	const close = () => closing ??= (async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((done) => server.close(() => done()));
		if (folder) await rm(folder, { recursive: true, force: true });
	})();
	server.on("error", () => { void close().catch(() => {}); });
	server.unref();
	return { endpoint, token, close };
}

export async function connectToApprovals(endpoint?: string, token?: string) {
	if (!endpoint || !token || !/^[0-9a-f]{64}$/.test(token)) throw new Error(`set ${APPROVAL_ENDPOINT} and ${APPROVAL_TOKEN} from a running terminal session`);
	const socket = createConnection(endpoint);
	const ready = Promise.withResolvers<void>();
	const requests = new Map<string, (reply: ApprovalReply) => void>();
	let connected = false;
	const timeout = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT);
	socket.on("error", () => socket.destroy());
	socket.once("close", () => {
		connected = false;
		ready.reject(new Error("could not connect to or authenticate with the parent session"));
		for (const finish of requests.values()) finish(approvalError("connection closed"));
	});
	socket.once("connect", () => {
		try { send(socket, { type: "hello", version: VERSION, token }); } catch { socket.destroy(); }
	});
	frames(socket, (message) => {
		if (!connected) {
			if (message.type !== "ready" || message.version !== VERSION) { socket.destroy(); return; }
			connected = true;
			ready.resolve();
			return;
		}
		const finish = typeof message.id === "string" ? requests.get(message.id) : undefined;
		if (message.type !== "reply") { socket.destroy(); return; }
		if (!finish) return;
		if (message.decision === "allow") finish({ decision: "allow" });
		else if ((message.decision === "deny" || message.decision === "error") && typeof message.reason === "string") {
			finish({ decision: message.decision, reason: message.reason });
		} else socket.destroy();
	});
	try { await ready.promise; } finally { clearTimeout(timeout); }
	socket.unref();
	return {
		get connected() { return connected && !socket.destroyed; },
		close() { socket.destroy(); },
		request(payload: unknown, signal?: AbortSignal): Promise<ApprovalReply> {
			if (!connected || socket.destroyed) return Promise.resolve(approvalError("connection closed"));
			if (signal?.aborted) return Promise.resolve(approvalError("request cancelled"));
			const id = randomUUID();
			return new Promise((resolve) => {
				const finish = (reply: ApprovalReply) => {
					requests.delete(id);
					signal?.removeEventListener("abort", cancel);
					if (!requests.size) socket.unref();
					resolve(reply);
				};
				const cancel = () => {
					try { send(socket, { type: "cancel", id }); } catch { socket.destroy(); }
					finish(approvalError("request cancelled"));
				};
				socket.ref();
				requests.set(id, finish);
				signal?.addEventListener("abort", cancel, { once: true });
				try { send(socket, { type: "request", id, payload }); }
				catch { finish(approvalError("request could not be sent")); }
			});
		},
	};
}
