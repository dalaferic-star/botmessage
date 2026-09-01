FROM node:18-bullseye-slim

# Baileys n'a pas besoin de Chromium — image ultra légère
RUN apt-get update && apt-get install -y \
    ca-certificates \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY . .

# Dossier de session WhatsApp persistant
RUN mkdir -p auth_info

EXPOSE 3000

CMD ["node", "--max-old-space-size=384", "--optimize-for-size", "index.js"]
