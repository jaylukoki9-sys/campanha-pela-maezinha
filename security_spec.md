# Especificação de Segurança Firestore (Phase 0)

## 1. Invariantes de Dados
1. Visitantes públicos podem ler apenas doações confirmadas (`confirmada == true`) e o documento público `/campanha/estado`.
2. Doações por confirmar (`confirmada == false`) só podem ser listadas ou lidas por administradores verificados (`isAdmin()`).
3. Apenas administradores verificados (`email_verified == true` e email autorizado ou presença em `/admins/{uid}`) podem criar, confirmar, editar ou eliminar documentos em `/doacoes/{doacaoId}` e actualizar `/campanha/estado`.
4. `criadoEm`, `atualizadoEm` e `confirmadaEm` (quando confirmada) devem igualar `request.time`.
5. `criadoPorUid` e `criadoEm` são imutáveis após criação.
6. Todos os campos de texto têm limites estritos de comprimento (`nome <= 80`, `mensagem <= 280`, `referencia <= 32`) e valores monetários têm limites válidos (`100 <= valor <= 100000000`).
7. Em `/comprovativos/{comprovativoId}`, visitantes públicos podem apenas criar submissões com `estado == 'pendente'`, ficheiro validado (`application/pdf`, `image/jpeg`, `image/png`, `image/webp`, `1 <= ficheiroTamanhoBytes <= 5242880`, `1 <= ficheiroNome.size() <= 160`) e timestamps do servidor; nunca podem ler, listar, actualizar ou eliminar comprovativos.
8. Apenas administradores verificados (`isAdmin()`) podem ler, listar, alterar `estado` (`'pendente'`, `'confirmado'`, `'rejeitado'`) ou eliminar comprovativos em `/comprovativos/{comprovativoId}`.

## 2. Payloads Adversariais ("Dirty Dozen")
1. Visitante anónimo tenta listar `/doacoes` sem filtro `confirmada == true` -> `PERMISSION_DENIED`.
2. Visitante não autenticado tenta `get` de documento `/doacoes/{id}` com `confirmada: false` -> `PERMISSION_DENIED`.
3. Utilizador autenticado comum (não admin) tenta criar doação em `/doacoes/{id}` -> `PERMISSION_DENIED`.
4. Utilizador com email de admin mas `email_verified: false` tenta criar ou confirmar doação -> `PERMISSION_DENIED`.
5. Admin tenta criar doação com campo extra fantasma (`ghostField: true`) -> `PERMISSION_DENIED`.
6. Admin tenta criar doação com `valor: -500` ou `valor: 0` -> `PERMISSION_DENIED`.
7. Admin tenta criar doação com `nome` de 500 caracteres (> 80) -> `PERMISSION_DENIED`.
8. Admin tenta criar doação com `criadoEm` falso no cliente (diferente de `request.time`) -> `PERMISSION_DENIED`.
9. Admin tenta criar doação com `criadoPorUid` de outro utilizador -> `PERMISSION_DENIED`.
10. Admin tenta actualizar doação alterando `criadoEm` ou `criadoPorUid` -> `PERMISSION_DENIED`.
11. Admin tenta usar ID de documento com caracteres inválidos (`../../evil`) -> `PERMISSION_DENIED`.
12. Utilizador comum tenta escrever em `/admins/{uid}` para se autopromover a admin -> `PERMISSION_DENIED`.
13. Visitante público tenta ler ou listar `/comprovativos` (expondo ficheiros/nomes de outros doadores) -> `PERMISSION_DENIED`.
14. Visitante público tenta criar comprovativo já marcado como `estado: 'confirmado'` ou com MIME `text/html` / tamanho `> 5MB` -> `PERMISSION_DENIED`.
