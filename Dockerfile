FROM node:22-slim
WORKDIR /app
COPY . .
ENV NODE_ENV=production
ENV HOST=0.0.0.0
EXPOSE 8787
VOLUME /app/data
CMD ["node", "src/main.ts"]
