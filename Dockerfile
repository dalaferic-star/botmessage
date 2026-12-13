FROM node:22-slim

ENV NODE_ENV=production \
    PORT=3000

RUN apt-get update && apt-get install -y \
    ca-certificates \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
COPY scripts/patch-baileys-success-ack.js ./scripts/patch-baileys-success-ack.js
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# Dossier de session WhatsApp persistant appartenant à l'utilisateur non-root
RUN mkdir -p /app/auth_info && chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--max-old-space-size=384", "--optimize-for-size", "index.js"]
