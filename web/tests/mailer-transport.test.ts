import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import nodemailer from "nodemailer";
import { sendSigningInvite } from "../lib/mailer.ts";

test("mailer verifies and sends normal fields and SES headers through local SMTP", { timeout: 15_000 }, async () => {
  const messages: string[] = [];
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(5_000, () => socket.destroy());
    socket.setEncoding("utf8");
    let pending = "";
    let data: string[] | null = null;
    let total = 0;
    socket.write("220 localhost fixture SMTP\r\n");
    socket.on("data", (chunk: string) => {
      total += chunk.length;
      if (total > 1_000_000) { socket.destroy(); return; }
      pending += chunk;
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) break;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data !== null) {
          if (line === ".") {
            messages.push(data.join("\r\n"));
            data = null;
            socket.write("250 queued locally\r\n");
          } else data.push(line.replace(/^\.\./, "."));
          continue;
        }
        commands.push(line);
        if (/^(EHLO|HELO) /.test(line)) socket.write("250 localhost\r\n");
        else if (/^(MAIL FROM:|RCPT TO:)/.test(line)) socket.write("250 accepted\r\n");
        else if (line === "DATA") { data = []; socket.write("354 end with dot\r\n"); }
        else if (line === "QUIT") socket.end("221 goodbye\r\n");
        else socket.write("500 unsupported fixture command\r\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const transport = nodemailer.createTransport({ host: "127.0.0.1", port: address.port, secure: false });
  try {
    assert.equal(await transport.verify(), true);
    Object.assign(process.env, {
      SMTP_HOST: "127.0.0.1", SMTP_PORT: String(address.port),
      SMTP_FROM: "Fixture Sender <sender@example.test>", APP_URL: "https://example.test",
    });
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.SES_CONFIGURATION_SET;
    const invite = {
      to: "recipient@example.test", signerName: "Fixture Recipient", envelopeTitle: "Fixture document",
      orgName: "Fixture Org", replyTo: "reply@example.test", link: "https://example.test/sign/fixture",
    };
    assert.equal(await sendSigningInvite(invite), true);
    process.env.SES_CONFIGURATION_SET = "fixture-configuration";
    assert.equal(await sendSigningInvite(invite), true);
    assert.equal(messages.length, 2);
    for (const message of messages) {
      assert.match(message, /^From: .*sender@example\.test/m);
      assert.match(message, /^To: recipient@example\.test/m);
      assert.match(message, /^Reply-To: reply@example\.test/m);
      const subject = message.match(/^Subject: ([^\r]*(?:\r\n[ \t][^\r]*)*)/m)?.[1] ?? "";
      const decodedSubject = subject.replace(/\r\n[ \t]+/g, " ")
        .replace(/\?=\s+(?==\?)/g, "?=")
        .replace(/=\?UTF-8\?Q\?([^?]*)\?=/gi, (_word, value: string) =>
          decodeURIComponent(value.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, "%$1")));
      assert.equal(decodedSubject, 'Fixture Org: please sign "Fixture document"');
      assert.match(message, /https:\/\/example\.test\/sign\/fixture/);
    }
    assert.doesNotMatch(messages[0], /^X-SES-CONFIGURATION-SET:/im);
    assert.match(messages[1], /^X-SES-CONFIGURATION-SET: fixture-configuration/im);
    assert.equal(commands.filter((line) => line.startsWith("MAIL FROM:")).length, 2);
  } finally {
    transport.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
