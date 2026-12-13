const { loadBaileys } = require('./baileys-loader');

/**
 * Déballe les wrappers Baileys (ephemeralMessage, viewOnceMessage, documentWithCaptionMessage, etc.).
 */
function unwrapMessageContent(message) {
    if (!message || typeof message !== 'object') return null;

    let current = message;
    for (let i = 0; i < 4; i++) {
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
        } else if (current.viewOnceMessage?.message) {
            current = current.viewOnceMessage.message;
        } else if (current.viewOnceMessageV2?.message) {
            current = current.viewOnceMessageV2.message;
        } else if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }
    return current;
}

function toNumericFileLength(fileLength) {
    if (fileLength == null) return null;
    if (typeof fileLength === 'number') return fileLength;
    if (typeof fileLength === 'string') return parseInt(fileLength, 10) || null;
    if (typeof fileLength === 'object' && typeof fileLength.toNumber === 'function') {
        return fileLength.toNumber();
    }
    if (typeof fileLength === 'object' && typeof fileLength.low === 'number') {
        return fileLength.low;
    }
    return null;
}

async function tryDownloadMedia(rawMsg, sock, maxMediaBytes, downloader) {
    try {
        const dlFn = downloader || (await loadBaileys()).downloadMediaMessage;
        const buffer = await dlFn(
            rawMsg,
            'buffer',
            {},
            sock ? { reuploadRequest: sock.updateMediaMessage } : {}
        );
        if (!Buffer.isBuffer(buffer)) {
            return { error: 'Média non téléchargeable' };
        }
        if (buffer.length > maxMediaBytes) {
            return {
                skipped: true,
                reason: `Taille média (${buffer.length} octets) supérieure à la limite (${maxMediaBytes} octets)`
            };
        }
        return {
            base64: buffer.toString('base64'),
            sizeBytes: buffer.length
        };
    } catch (err) {
        return { error: err?.message || 'Erreur téléchargement média' };
    }
}

/**
 * Parse un message entrant multimodal (texte, audio/note vocale, image, PDF/document, vidéo, réponse interactive).
 */
async function parseIncomingMessage(rawMsg, sock, options = {}) {
    const {
        enableMediaDownload = true,
        maxMediaBytes = 5 * 1024 * 1024,
        downloader = null
    } = options;

    const unwrapped = unwrapMessageContent(rawMsg?.message);
    if (!unwrapped) {
        return { messageType: 'unknown', text: '', interactive: null, media: null };
    }

    const { getContentType } = await loadBaileys();
    const contentType = getContentType(unwrapped);

    // 1. Texte simple ou étendu
    if (contentType === 'conversation') {
        return {
            messageType: 'text',
            text: unwrapped.conversation || '',
            interactive: null,
            media: null
        };
    }

    if (contentType === 'extendedTextMessage') {
        return {
            messageType: 'text',
            text: unwrapped.extendedTextMessage?.text || '',
            interactive: null,
            media: null
        };
    }

    // 2. Réponses interactives (boutons, listes, templates)
    if (contentType === 'buttonsResponseMessage') {
        const btn = unwrapped.buttonsResponseMessage;
        return {
            messageType: 'interactive',
            text: btn?.selectedDisplayText || btn?.selectedButtonId || '',
            interactive: {
                kind: 'button_reply',
                id: btn?.selectedButtonId || '',
                title: btn?.selectedDisplayText || ''
            },
            media: null
        };
    }

    if (contentType === 'listResponseMessage') {
        const list = unwrapped.listResponseMessage;
        return {
            messageType: 'interactive',
            text: list?.title || list?.singleSelectReply?.selectedRowId || '',
            interactive: {
                kind: 'list_reply',
                id: list?.singleSelectReply?.selectedRowId || '',
                title: list?.title || '',
                description: list?.description || ''
            },
            media: null
        };
    }

    if (contentType === 'templateButtonReplyMessage') {
        const tpl = unwrapped.templateButtonReplyMessage;
        return {
            messageType: 'interactive',
            text: tpl?.selectedDisplayText || tpl?.selectedId || '',
            interactive: {
                kind: 'template_button_reply',
                id: tpl?.selectedId || '',
                title: tpl?.selectedDisplayText || ''
            },
            media: null
        };
    }

    if (contentType === 'interactiveResponseMessage') {
        const resp = unwrapped.interactiveResponseMessage;
        let parsedParams = null;
        const rawJson = resp?.nativeFlowResponseMessage?.paramsJson;
        if (rawJson) {
            try {
                parsedParams = JSON.parse(rawJson);
            } catch (e) {
                parsedParams = { raw: rawJson };
            }
        }
        return {
            messageType: 'interactive',
            text: resp?.body?.text || parsedParams?.id || '',
            interactive: {
                kind: 'native_flow_reply',
                id: parsedParams?.id || '',
                title: resp?.body?.text || '',
                params: parsedParams
            },
            media: null
        };
    }

    // 3. Notes vocales & Audio (très utilisés pour les questions des élèves)
    if (contentType === 'audioMessage') {
        const audio = unwrapped.audioMessage;
        const declaredSize = toNumericFileLength(audio?.fileLength);
        const media = {
            kind: audio?.ptt ? 'voice_note' : 'audio',
            ptt: Boolean(audio?.ptt),
            mimetype: audio?.mimetype || 'audio/ogg; codecs=opus',
            seconds: audio?.seconds || 0,
            declaredSizeBytes: declaredSize,
            base64: null
        };

        if (enableMediaDownload && (declaredSize === null || declaredSize <= maxMediaBytes)) {
            const dl = await tryDownloadMedia(rawMsg, sock, maxMediaBytes, downloader);
            if (dl.base64) {
                media.base64 = dl.base64;
                media.sizeBytes = dl.sizeBytes;
            } else if (dl.skipped) {
                media.downloadSkippedReason = dl.reason;
            } else if (dl.error) {
                media.downloadError = dl.error;
            }
        } else if (declaredSize !== null && declaredSize > maxMediaBytes) {
            media.downloadSkippedReason = `Audio trop volumineux (${declaredSize} octets > ${maxMediaBytes} octets)`;
        }

        return {
            messageType: audio?.ptt ? 'voice_note' : 'audio',
            text: '',
            interactive: null,
            media
        };
    }

    // 4. Images (exercices, cahiers, tableaux pour OCR/Vision)
    if (contentType === 'imageMessage') {
        const image = unwrapped.imageMessage;
        const declaredSize = toNumericFileLength(image?.fileLength);
        const media = {
            kind: 'image',
            mimetype: image?.mimetype || 'image/jpeg',
            caption: image?.caption || '',
            width: image?.width || null,
            height: image?.height || null,
            declaredSizeBytes: declaredSize,
            base64: null
        };

        if (enableMediaDownload && (declaredSize === null || declaredSize <= maxMediaBytes)) {
            const dl = await tryDownloadMedia(rawMsg, sock, maxMediaBytes, downloader);
            if (dl.base64) {
                media.base64 = dl.base64;
                media.sizeBytes = dl.sizeBytes;
            } else if (dl.skipped) {
                media.downloadSkippedReason = dl.reason;
            } else if (dl.error) {
                media.downloadError = dl.error;
            }
        } else if (declaredSize !== null && declaredSize > maxMediaBytes) {
            media.downloadSkippedReason = `Image trop volumineuse (${declaredSize} octets > ${maxMediaBytes} octets)`;
        }

        return {
            messageType: 'image',
            text: image?.caption || '',
            interactive: null,
            media
        };
    }

    // 5. Documents (PDF de cours, devoirs, fiches)
    if (contentType === 'documentMessage') {
        const doc = unwrapped.documentMessage;
        const declaredSize = toNumericFileLength(doc?.fileLength);
        const media = {
            kind: 'document',
            mimetype: doc?.mimetype || 'application/octet-stream',
            fileName: doc?.fileName || doc?.title || 'document',
            caption: doc?.caption || '',
            pageCount: doc?.pageCount || null,
            declaredSizeBytes: declaredSize,
            base64: null
        };

        if (enableMediaDownload && (declaredSize === null || declaredSize <= maxMediaBytes)) {
            const dl = await tryDownloadMedia(rawMsg, sock, maxMediaBytes, downloader);
            if (dl.base64) {
                media.base64 = dl.base64;
                media.sizeBytes = dl.sizeBytes;
            } else if (dl.skipped) {
                media.downloadSkippedReason = dl.reason;
            } else if (dl.error) {
                media.downloadError = dl.error;
            }
        } else if (declaredSize !== null && declaredSize > maxMediaBytes) {
            media.downloadSkippedReason = `Document trop volumineux (${declaredSize} octets > ${maxMediaBytes} octets)`;
        }

        return {
            messageType: 'document',
            text: doc?.caption || '',
            interactive: null,
            media
        };
    }

    // 6. Vidéo (métadonnées + légende sans téléchargement lourd par défaut)
    if (contentType === 'videoMessage') {
        const video = unwrapped.videoMessage;
        return {
            messageType: 'video',
            text: video?.caption || '',
            interactive: null,
            media: {
                kind: 'video',
                mimetype: video?.mimetype || 'video/mp4',
                seconds: video?.seconds || 0,
                caption: video?.caption || '',
                declaredSizeBytes: toNumericFileLength(video?.fileLength),
                base64: null
            }
        };
    }

    return {
        messageType: contentType || 'unknown',
        text: '',
        interactive: null,
        media: null
    };
}

/**
 * Formate un objet interactif (compatible schéma WhatsApp Cloud API) en message texte structuré numéroté
 * pour une compatibilité fiable sur tous les clients WhatsApp.
 */
function formatInteractiveAsText(interactive) {
    if (!interactive || typeof interactive !== 'object') return '';

    const lines = [];
    if (interactive.header) {
        lines.push(`*${String(interactive.header).trim()}*`);
    }
    if (interactive.body) {
        if (lines.length > 0) lines.push('');
        lines.push(String(interactive.body).trim());
    }

    if (Array.isArray(interactive.buttons) && interactive.buttons.length > 0) {
        lines.push('');
        interactive.buttons.forEach((btn, idx) => {
            const title = btn.title || btn.id || `Option ${idx + 1}`;
            lines.push(`${idx + 1}. ${title}`);
        });
    }

    if (Array.isArray(interactive.sections) && interactive.sections.length > 0) {
        let counter = 1;
        for (const section of interactive.sections) {
            lines.push('');
            if (section.title) {
                lines.push(`*${String(section.title).trim()}*`);
            }
            if (Array.isArray(section.rows)) {
                for (const row of section.rows) {
                    const title = row.title || row.id || `Option ${counter}`;
                    const desc = row.description ? ` — ${row.description}` : '';
                    lines.push(`${counter}. ${title}${desc}`);
                    counter++;
                }
            }
        }
    }

    if (interactive.footer) {
        lines.push('');
        lines.push(`_${String(interactive.footer).trim()}_`);
    }

    return lines.join('\n').trim();
}

/**
 * Construit la liste des payloads Baileys sortants à partir du corps JSON de /api/send-message.
 * Retourne des objets sérialisables (pour la file persistante PostgreSQL) ou prêts à l'envoi.
 */
function buildOutgoingPayloads(body) {
    const items = [];
    const text = typeof body.message === 'string'
        ? body.message.trim()
        : (typeof body.text === 'string' ? body.text.trim() : '');

    if (text) {
        items.push({ kind: 'text', text });
    }

    if (body.interactive && typeof body.interactive === 'object') {
        const rendered = formatInteractiveAsText(body.interactive);
        if (rendered) {
            items.push({ kind: 'text', text: rendered, interactive: body.interactive });
        }
    }

    // Rétrocompatibilité pdfBase64 / pdfName
    if (body.pdfBase64 && body.pdfName) {
        items.push({
            kind: 'document',
            base64: body.pdfBase64,
            mimetype: 'application/pdf',
            fileName: body.pdfName,
            caption: typeof body.pdfCaption === 'string' ? body.pdfCaption : undefined
        });
    }

    // Support multimodal générique : media (objet ou tableau)
    const mediaList = Array.isArray(body.media)
        ? body.media
        : (body.media && typeof body.media === 'object' ? [body.media] : []);

    for (const item of mediaList) {
        if (!item || !item.base64) continue;
        const type = item.type || 'document';
        if (type === 'image') {
            items.push({
                kind: 'image',
                base64: item.base64,
                mimetype: item.mimetype || 'image/jpeg',
                caption: item.caption || undefined
            });
        } else if (type === 'audio' || type === 'voice_note') {
            items.push({
                kind: 'audio',
                base64: item.base64,
                mimetype: item.mimetype || 'audio/ogg; codecs=opus',
                ptt: type === 'voice_note' ? true : Boolean(item.ptt)
            });
        } else {
            items.push({
                kind: 'document',
                base64: item.base64,
                mimetype: item.mimetype || 'application/pdf',
                fileName: item.fileName || 'document.pdf',
                caption: item.caption || undefined
            });
        }
    }

    return items;
}

/**
 * Convertit un item sérialisé de la file d'attente en contenu Baileys sendMessage().
 */
function toBaileysMessageContent(item) {
    if (item.kind === 'text') {
        return { text: item.text };
    }
    if (item.kind === 'image') {
        const content = {
            image: Buffer.from(item.base64, 'base64'),
            mimetype: item.mimetype || 'image/jpeg'
        };
        if (item.caption) content.caption = item.caption;
        return content;
    }
    if (item.kind === 'audio') {
        return {
            audio: Buffer.from(item.base64, 'base64'),
            mimetype: item.mimetype || 'audio/ogg; codecs=opus',
            ptt: Boolean(item.ptt)
        };
    }
    if (item.kind === 'document') {
        const content = {
            document: Buffer.from(item.base64, 'base64'),
            mimetype: item.mimetype || 'application/pdf',
            fileName: item.fileName || 'document.pdf'
        };
        if (item.caption) content.caption = item.caption;
        return content;
    }
    throw new Error(`Type de message sortant non supporté: ${item.kind}`);
}

module.exports = {
    unwrapMessageContent,
    parseIncomingMessage,
    formatInteractiveAsText,
    buildOutgoingPayloads,
    toBaileysMessageContent
};
