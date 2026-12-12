FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

RUN apk add --no-cache ffmpeg

COPY --chown=node:node package.json server.js index.html image-simulation.cjs animation-gif.cjs simulation-video.cjs ./
COPY lang-toggle.js ./

USER node
EXPOSE 8765
CMD ["node", "server.js"]
