/**
 * Normalisation et validation des numéros de téléphone pour EDU-IA BENIN.
 *
 * Prend en charge :
 * - Le nouveau plan de numérotation du Bénin à 10 chiffres (préfixe 01 -> 22901XXXXXXXX)
 * - La rétrocompatibilité avec les anciens numéros béninois à 8 chiffres (normalisés en 22901XXXXXXXX,
 *   avec fallback possible vers 229XXXXXXXX si le compte WhatsApp n'a pas encore migré)
 * - Les numéros internationaux au format E.164 (10 à 15 chiffres)
 */

function formatPhoneNumber(rawPhone) {
    if (typeof rawPhone !== 'string' && typeof rawPhone !== 'number') {
        return {
            full: null,
            legacyFallback: null,
            localDigits: '',
            country: null,
            normalizedFromLegacy: false,
            isValid: false,
            error: 'Numéro de téléphone requis.'
        };
    }

    const trimmed = String(rawPhone).trim();
    if (!trimmed) {
        return {
            full: null,
            legacyFallback: null,
            localDigits: '',
            country: null,
            normalizedFromLegacy: false,
            isValid: false,
            error: 'Numéro de téléphone vide.'
        };
    }

    const hasExplicitIntlPrefix = trimmed.startsWith('+') || trimmed.startsWith('00');
    let digits = trimmed.replace(/\D/g, '');

    if (trimmed.startsWith('00')) {
        digits = digits.slice(2);
    }

    // 1. Cas Bénin explicite avec indicatif 229
    if (digits.startsWith('229')) {
        const local = digits.slice(3);

        // Nouveau format Bénin à 10 chiffres : 01 + 8 chiffres
        if (local.length === 10 && local.startsWith('01')) {
            return {
                full: `229${local}`,
                legacyFallback: `229${local.slice(2)}`,
                localDigits: local,
                country: 'BJ',
                normalizedFromLegacy: false,
                isValid: true
            };
        }

        // Ancien format Bénin à 8 chiffres (avant migration ARCEP -> préfixe 01 ajouté)
        if (local.length === 8) {
            return {
                full: `22901${local}`,
                legacyFallback: `229${local}`,
                localDigits: `01${local}`,
                country: 'BJ',
                normalizedFromLegacy: true,
                isValid: true
            };
        }

        return {
            full: null,
            legacyFallback: null,
            localDigits: local,
            country: 'BJ',
            normalizedFromLegacy: false,
            isValid: false,
            error: 'Numéro béninois invalide. Format attendu : 01 XX XX XX XX (10 chiffres) ou +229 01 XX XX XX XX.'
        };
    }

    // 2. Cas Bénin local sans indicatif 229
    if (!hasExplicitIntlPrefix) {
        // Nouveau format local 10 chiffres commençant par 01
        if (digits.length === 10 && digits.startsWith('01')) {
            return {
                full: `229${digits}`,
                legacyFallback: `229${digits.slice(2)}`,
                localDigits: digits,
                country: 'BJ',
                normalizedFromLegacy: false,
                isValid: true
            };
        }

        // Ancien format local 8 chiffres (ne commençant pas par 0)
        if (digits.length === 8 && !digits.startsWith('0')) {
            return {
                full: `22901${digits}`,
                legacyFallback: `229${digits}`,
                localDigits: `01${digits}`,
                country: 'BJ',
                normalizedFromLegacy: true,
                isValid: true
            };
        }
    }

    // 3. Cas international E.164 (hors Bénin)
    if (!digits.startsWith('0') && digits.length >= 10 && digits.length <= 15) {
        return {
            full: digits,
            legacyFallback: null,
            localDigits: digits,
            country: 'INTL',
            normalizedFromLegacy: false,
            isValid: true
        };
    }

    return {
        full: null,
        legacyFallback: null,
        localDigits: digits,
        country: null,
        normalizedFromLegacy: false,
        isValid: false,
        error: `Numéro "${trimmed}" invalide. Attendu : numéro béninois à 10 chiffres (01XXXXXXXX / +22901XXXXXXXX) ou format international E.164.`
    };
}

function extractPhoneFromJid(jid) {
    if (!jid || typeof jid !== 'string') return '';
    return jid.split('@')[0].split(':')[0].replace(/\D/g, '');
}

function toWhatsAppJid(fullNumber) {
    return `${String(fullNumber).replace(/\D/g, '')}@s.whatsapp.net`;
}

module.exports = {
    formatPhoneNumber,
    extractPhoneFromJid,
    toWhatsAppJid
};
