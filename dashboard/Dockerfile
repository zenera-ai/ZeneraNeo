FROM node:24-bookworm-slim
WORKDIR /opt/zeneraneo
COPY . .
RUN npm ci --no-audit --no-fund && npm run build && mkdir -p /data node_modules/.vite && chown node:node /data node_modules/.vite
ENV NODE_ENV=production ZEN_DASH_DIR=/data ZEN_DASH_LINK=/data/startup ZEN_DASH_PORT=8790
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.ZEN_DASH_PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","dashboard/server.mjs"]
