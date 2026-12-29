export const MOCK = `
const fs = require("node:fs");
const path = require("node:path");
const dir = process.cwd();
const has = (name) => fs.existsSync(path.join(dir, name));
if (has(".fake-fail")) process.exit(1);
const send = (message) => {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
	process.stdout.write(body);
};
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const challenge = {
	kind: "device-code",
	verificationUri: has(".fake-bad-url") ? "https://github.example.test/login/device" : "https://github.com/login/device",
	userCode: has(".fake-bad-code") ? "abcd-1234" : "ABCD-1234",
	expiresIn: 900, interval: 5,
};
const finished = { kind: "completed", account: { accountId: "fake", ...(has(".fake-first-user") ? { kind: "gitHub", host: "https://github.com", login: "octo-first", health: "available", supportsInference: true } : {}) } };
let sid, selected, shown = false, waiting = false, ended = false;
const done = () => { ended = true; };
const confirmed = () => new Promise((resolve) => {
	const poll = setInterval(() => { if (has(".fake-confirm")) { clearInterval(poll); resolve(); } }, 20);
});
const handle = (message) => {
	if (message.id === undefined) { if (waiting) done(); return; }
	if (message.method === "account.list" && has(".fake-account-list")) { done(); return reply(message.id, [{kind:"gitHub",host:"https://github.com",login:"octo-example",health:"available",supportsInference:true}]); }
	if (message.method === "account.list") return reply(message.id, has(".existing") ? [{accountId:"stale",health:"unavailable"}] : []);
	if (message.method === "account.authenticate.begin" && message.params.kind === "gitHub" && message.params.method === "device-code") return reply(message.id, { flowId: "flow-1" });
	if (message.method === "account.authenticate.advance") {
		if (ended) return reply(message.id, finished);
		// after consent the same call returns the finished account
		if (message.params.flowId !== "flow-1" || (message.params.allowPlaintext === true) !== waiting) process.exit(2);
		if (waiting) { done(); return reply(message.id, finished); }
		if (!shown) {
			shown = true;
			fs.writeFileSync(".challenge", "");
			reply(message.id, challenge);
			if (has(".fake-fail-after-code")) setTimeout(() => process.exit(1), 50);
			return;
		}
		if (has(".fake-plaintext-required")) {
			waiting = true;
			const ask = () => reply(message.id, { kind: "plaintext-consent-required" });
			if (has(".fake-wait-device")) return void confirmed().then(ask);
			return setTimeout(ask, 100);
		}
		return void confirmed().then(() => { done(); reply(message.id, finished); });
	}
	if (message.method === "mcp.discover") return reply(message.id, { servers: [{name:"dummy"}] });
	if (message.method === "session.create" && message.params.mcp.disabledServers.includes("dummy") && !message.params.enableConfigDiscovery) {
		sid = message.params.sessionId;
		return reply(message.id, {sessionId:sid});
	}
	if (sid && message.params.sessionId === sid) {
		if (message.method === "session.account.setActive" && message.params.accountId === "fake") { selected = true; return reply(message.id, null); }
		if (message.method === "session.detach") return reply(message.id, {success:true});
		if (message.method === "session.delete" && selected) { fs.writeFileSync(".cleaned", ""); return reply(message.id, {success:true}); }
	}
	if (message.method === "connect") return reply(message.id, { protocolVersion: 4 });
	process.exit(3);
};
let held = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	held = Buffer.concat([held, chunk]);
	for (;;) {
		const head = held.indexOf("\\r\\n\\r\\n");
		if (head < 0) return;
		const length = Number((/content-length:\\s*(\\d+)/i.exec(held.subarray(0, head).toString()) || [])[1]);
		if (!length || held.length < head + 4 + length) return;
		const message = JSON.parse(held.subarray(head + 4, head + 4 + length).toString());
		held = held.subarray(head + 4 + length);
		handle(message);
	}
});
process.stdin.on("end", () => { if (ended) fs.writeFileSync(".flushed", ""); process.exit(ended ? 0 : 1); });
`;
