# Isometric Arena game server. No npm packages needed: just Node.
#   docker build -t isometric-arena .
#   docker run -p 8124:8124 --stop-timeout 300 isometric-arena
# (--stop-timeout gives running matches time to finish on a restart; see DEPLOY.md)
FROM node:22-alpine

WORKDIR /app
COPY . .

# Listen on all interfaces inside the container (the default, 127.0.0.1,
# would only be reachable from inside it).
ENV HOST=0.0.0.0 \
    PORT=8124 \
    NODE_ENV=production

EXPOSE 8124
USER node

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" > /dev/null || exit 1

# Run node directly (not through npm) so it receives the stop signal and can
# finish running matches before exiting.
CMD ["node", "server/server.js"]
