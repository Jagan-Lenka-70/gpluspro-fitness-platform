FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Browser-visible URLs of the core/gateway services (build-time for Vite).
ARG VITE_API_URL=http://localhost:4000
ARG VITE_GATEWAY_URL=http://localhost:4001
ENV VITE_API_URL=$VITE_API_URL VITE_GATEWAY_URL=$VITE_GATEWAY_URL
RUN npm run build

FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
