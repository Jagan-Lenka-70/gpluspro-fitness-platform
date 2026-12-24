# One image for both backend services; choose at run time:
#   docker run <image> node core-service.js
#   docker run <image> node gateway-service.js
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json *.js ./
USER node
EXPOSE 4000 4001
CMD ["node", "core-service.js"]
