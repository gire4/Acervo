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
A pasta `server/` tem o servidor de contas. Ele não usa nenhuma biblioteca externa: só o Node.js 22.5 ou mais novo, com o SQLite que já vem nele.

O que ele faz:
- Cadastro e login com usuário ou e-mail. A senha é guardada com hash scrypt e sal próprio, nunca em texto.
- Sessão por token, válida por 30 dias. O token fica no navegador, e o servidor guarda só o hash dele.
- A estante, o perfil e a biografia ficam no servidor, então dá para entrar de qualquer aparelho. O site salva no navegador na hora e envia ao servidor logo depois.
- Troca de senha (os outros aparelhos saem da conta).
- Limite de tentativas de login e de cadastro.
- Serve também o próprio site (`index.html`, `filmes.json`, `tmdb.json`).

### Rodar no computador
```
cd server
npm start
```
Depois abra http://localhost:3000. O banco fica em `server/data/faves.db`, que não vai para o Git.

Testes: `cd server && npm test`.

### Colocar no ar
O GitHub Pages só serve arquivos, então o servidor precisa de outra hospedagem com disco que não se apague (para o banco). Opções: Render (com disco), Railway (com volume) ou Fly.io (com volume). O `Dockerfile` da raiz já está pronto: monte o volume em `/data`.

Variáveis de ambiente:
- `PORT`: porta (padrão 3000).
- `DB_PATH`: caminho do banco (no Docker, `/data/faves.db`).
- `TRUST_PROXY=1`: quando roda atrás do proxy da hospedagem (já vem no Docker).
- `ALLOWED_ORIGINS`: só se o site continuar no GitHub Pages, por exemplo `https://SEU-USUARIO.github.io`.

Há dois jeitos de usar:
1. **Tudo no servidor (mais simples):** abra o endereço do servidor e pronto, o site vem junto.
2. **Site no GitHub Pages e contas no servidor:** no `index.html`, preencha `<meta name="faves-api" content="https://endereço-do-servidor">` e defina `ALLOWED_ORIGINS` no servidor com o endereço do GitHub Pages.

Contas criadas na versão antiga (que ficavam só no navegador) não passam para o servidor: é preciso criar a conta de novo.

## Próximos passos
- Migrar para React, TypeScript e Tailwind
- Integrar RAWG, Google Books e AniList (TMDB já integrado nos filmes)
- Recuperar senha por e-mail
- Perfis públicos de outras pessoas vindos do servidor
