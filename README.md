# Acervo

Biblioteca pessoal e rede social de cultura e entretenimento: filmes, séries, animes, mangás, livros, jogos, quadrinhos e música.

Versão atual: protótipo navegável em um único arquivo (`index.html`), com dados de exemplo. Tudo o que você faz fica salvo só no seu navegador.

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

## Próximos passos
- Migrar para React, TypeScript e Tailwind
- Integrar RAWG, Google Books e AniList (TMDB já integrado nos filmes)
- Contas reais e banco de dados
