const fs = require('node:fs');
const path = require('node:path');

const baileysEntry = require.resolve('@whiskeysockets/baileys');
const baileysRoot = path.resolve(path.dirname(baileysEntry), '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(baileysRoot, 'package.json'), 'utf8'));
const version = String(packageJson.version || '');

// Baileys 6.7.20–6.7.24 removed the success-path message ACK. WhatsApp can
// close the stream with `Stream Errored (ack)` when it never receives it.
if (!/^6\.7\.(2[0-4])$/.test(version)) {
  console.log(`[Baileys ACK patch] No patch needed for Baileys ${version || 'unknown'}.`);
  process.exit(0);
}

const sourcePath = path.join(baileysRoot, 'lib', 'Socket', 'messages-recv.js');
let source = fs.readFileSync(sourcePath, 'utf8');
const eol = source.includes('\r\n') ? '\r\n' : '\n';
const ackBeforeUpsert = new RegExp(
  `^[\\t ]*await sendMessageAck\\(node\\);${eol.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}[\\t ]*await upsertMessage\\(msg, node\\.attrs\\.offline \\? 'append' : 'notify'\\);`,
  'm',
);
if (ackBeforeUpsert.test(source)) {
  console.log(`[Baileys ACK patch] Success-path ACK already present in ${version}.`);
  process.exit(0);
}

const successPath = new RegExp(
  `^([\\t ]*)cleanMessage\\(msg, authState\\.creds\\.me\\.id\\);${eol.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}[\\t ]*await upsertMessage\\(msg, node\\.attrs\\.offline \\? 'append' : 'notify'\\);`,
  'm',
);
if (!successPath.test(source)) {
  throw new Error(`Baileys ${version} source changed; refusing to apply an unverified ACK patch.`);
}
source = source.replace(successPath, (_match, indent) =>
  `${indent}cleanMessage(msg, authState.creds.me.id);${eol}${indent}await sendMessageAck(node);${eol}${indent}await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify');`,
);
fs.writeFileSync(sourcePath, source, 'utf8');
console.log(`[Baileys ACK patch] Restored success-path ACK for Baileys ${version}.`);
