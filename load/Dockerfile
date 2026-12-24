# Socket load generator. Each container has its own source IP on the
# compose network, avoiding the single-Windows-client ephemeral-port
# ceiling (~1,991 connections to one destination) seen in host runs.
FROM node:22-alpine
WORKDIR /app
# socket-load.js resolves socket.io-client from ../backend/package.json
RUN mkdir -p /app/backend /app/load /app/results \
 && cd /app/backend && npm init -y >/dev/null && npm install --omit=dev socket.io-client@^4.8.4 \
 && npm cache clean --force
COPY socket-load.js aggregate-socket-results.js /app/load/
ENV GATEWAY_URL=http://gateway:4001 \
    CONNECTIONS=2000 \
    RAMP_MS=20000 \
    HOLD_MS=30000 \
    RESULT_FILE=/app/results/socket-load-gen-{hostname}.json
# TOKEN must be injected at run time via env_file (.env.load, gitignored).
CMD ["node", "/app/load/socket-load.js"]
