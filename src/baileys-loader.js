let baileysPromise = null;

/**
 * Charge dynamiquement `@whiskeysockets/baileys` (ESM pur depuis v7.x)
 * de manière compatible avec CommonJS sous Node 20, 22 et 24.
 */
async function loadBaileys() {
    if (!baileysPromise) {
        baileysPromise = import('@whiskeysockets/baileys').then((mod) => ({
            ...mod,
            makeWASocket: mod.makeWASocket || mod.default
        }));
    }
    return baileysPromise;
}

module.exports = {
    loadBaileys
};
