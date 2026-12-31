FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
# Records and the Robinhood sign-in live here, on a volume, outside the image.
RUN mkdir -p data && chown node:node data
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
EXPOSE 8787
VOLUME /app/data
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
