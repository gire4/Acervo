# Servidor do Faves (site + contas). O banco SQLite fica em /data: monte um volume ali.
FROM node:22-alpine
WORKDIR /app
COPY index.html filmes.json tmdb.json ./
COPY server/package.json server/server.js ./server/
ENV PORT=3000 DB_PATH=/data/faves.db TRUST_PROXY=1 NODE_ENV=production
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "server/server.js"]
