# syntax=docker/dockerfile:1
# The app image: the Fastify backend (run from its TypeScript sources by Node's type stripping)
# plus the Vite-built frontend it serves.

FROM node:26-alpine AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY contract/package.json contract/
COPY backend/package.json backend/
COPY frontend/package.json frontend/

FROM manifests AS frontend-build
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY contract/src contract/src
COPY frontend frontend
RUN npm run build -w frontend

FROM manifests AS backend-deps
RUN npm ci --omit=dev --no-audit --no-fund -w backend

FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=backend-deps /app/node_modules node_modules
COPY package.json ./
COPY contract/package.json contract/
COPY contract/src contract/src
COPY backend/package.json backend/
COPY backend/src backend/src
COPY backend/drizzle backend/drizzle
COPY --from=frontend-build /app/frontend/dist frontend/dist
USER node
EXPOSE 4000
CMD ["node", "backend/src/index.ts"]
