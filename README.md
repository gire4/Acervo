# Faves

Biblioteca pessoal e rede social de cultura e entretenimento: filmes, séries, animes, mangás, livros, jogos, quadrinhos e música.

Versão atual: protótipo navegável em um único arquivo (`index.html`), com dados de exemplo, e um servidor de contas (`server/`) para cadastro, login e para salvar a estante de cada pessoa.

## Como ver
Abra o link do GitHub Pages deste repositório (Settings > Pages).

## Como atualizar
Substitua o `index.html` e faça commit. O site se atualiza em cerca de 1 minuto.

## Filmes
A página **Filmes** junta três fontes:
- `filmes.json`: catálogo de 2000 a 2023 gerado a partir de [wikipedia-movie-data](https://github.com/prust/wikipedia-movie-data) (licença MIT).
- `tmdb.json`: filmes em cartaz e em breve no Brasil e os mais populares de cada ano, em português, vindos do [TMDB](https://www.themoviedb.org/). Este produto usa a API do TMDB, mas não é endossado nem certificado pelo TMDB.
- Wikipédia ao vivo: busca de qualquer ano e sinopses em português.

### Atualização automática (TMDB)
O `tmdb.json` é refeito todo dia às 06:17 (Brasília) pela GitHub Action `.github/workflows/atualizar-filmes.yml`, que roda `scripts/atualizar-filmes.mjs`.

Para funcionar, a dona do repositório precisa fazer uma vez:
1. Criar uma conta em themoviedb.org e pedir uma chave da API (Configurações > API, uso "Developer", não comercial).
2. Copiar o **Token de leitura da API**.
3. No GitHub: Settings > Secrets and variables > Actions > New repository secret. Nome: `TMDB_TOKEN`. Valor: o token.
4. Em Actions > "Atualizar filmes (TMDB)", clicar em **Run workflow** para a primeira rodada.

O site lê o `tmdb.json` direto do GitHub, então a lista nova aparece logo depois de cada rodada.

## Contas e servidor
A pasta `server/` tem o servidor de contas, em Node.js 22.5 ou mais novo. Ele guarda os dados num banco Postgres (no ar, usamos o Neon) ou, no computador, num arquivo SQLite.

O que ele faz:
- Cadastro com nome de exibição e @ (único, conferido enquanto a pessoa digita). Login com @ ou e-mail.
- Busca de pessoas pelo nome ou pelo @, e perfil público em `#u-@usuario` (sem e-mail nem coleções privadas). A senha é guardada com hash scrypt e sal próprio, nunca em texto.
- Sessão por token, válida por 30 dias. O token fica no navegador, e o servidor guarda só o hash dele.
- A estante, o perfil e a biografia ficam no servidor, então dá para entrar de qualquer aparelho. O site salva no navegador na hora e envia ao servidor logo depois.
- Troca de senha (os outros aparelhos saem da conta).
- Limite de tentativas de login e de cadastro.
- Serve também o próprio site (`index.html`, `filmes.json`, `tmdb.json`).

### Rodar no computador
```
cd server
npm install
npm start
```
Depois abra http://localhost:3000. Sem `DATABASE_URL`, o banco fica em `server/data/faves.db`, que não vai para o Git.

Testes: `cd server && npm test`. Para testar também com Postgres, passe um banco vazio em `TEST_DATABASE_URL`.

### No ar (grátis): Render + Neon
- **Neon** (neon.tech) guarda o banco. No painel do projeto, o botão **Connect** mostra o endereço do banco (começa com `postgresql://`). Esse endereço tem a senha do banco: não coloque no código nem mostre para ninguém.
- **Render** (render.com) roda o servidor, usando o `render.yaml` deste repositório: **New > Blueprint**, escolha este repositório e cole o endereço do Neon em `DATABASE_URL`.
- No `index.html`, `<meta name="faves-api" content="https://faves-mldk.onrender.com">` aponta para o endereço do Render, para o login funcionar no GitHub Pages. O servidor aceita chamadas de `https://gire4.github.io` (variável `ALLOWED_ORIGINS`).

No plano grátis o Render "dorme" após uns 15 minutos sem uso. A primeira visita depois disso pode levar até 1 minuto, e o site avisa isso na tela de login.

Outras variáveis: `PORT` (porta, padrão 3000), `DB_PATH` (arquivo SQLite quando não há `DATABASE_URL`) e `TRUST_PROXY=1` (atrás do proxy da hospedagem). O `Dockerfile` da raiz serve para outras hospedagens.

Contas criadas na versão antiga (que ficavam só no navegador) não passam para o servidor: é preciso criar a conta de novo.

## Próximos passos
- Migrar para React, TypeScript e Tailwind
- Integrar RAWG, Google Books e AniList (TMDB já integrado nos filmes)
- Recuperar senha por e-mail
- Perfis públicos de outras pessoas vindos do servidor
