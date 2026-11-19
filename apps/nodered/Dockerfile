# Node-RED mit den Kraken-Bausteinen (Prozess-Editor ohne Programmierung)
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
ENV NODE_ENV=production TZ=Europe/Berlin
RUN apk add --no-cache tzdata
WORKDIR /opt/node-red
COPY package.json package-lock.json ./
COPY node-red-contrib-kraken ./node-red-contrib-kraken
# npm install mit Sperrdatei statt npm ci: npm ci scheitert an den gebündelten Abhängigkeiten des E-Mail-Bausteins
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY settings.js auth.js hardening.js ./
COPY theme ./theme
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 1880
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:1880/prozesse/ >/dev/null || exit 1
CMD ["node", "node_modules/node-red/red.js", "--userDir", "/data", "--settings", "/opt/node-red/settings.js"]
