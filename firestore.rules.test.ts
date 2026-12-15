// Testes de especificação das regras Firestore (referência para os payloads adversariais)
export const dirtyDozenPayloads = [
  { id: 1, name: 'Unfiltered list on /doacoes by unauthenticated user', expect: 'PERMISSION_DENIED' },
  { id: 2, name: 'Get unconfirmed donation by unauthenticated user', expect: 'PERMISSION_DENIED' },
  { id: 3, name: 'Create donation by non-admin signed-in user', expect: 'PERMISSION_DENIED' },
  { id: 4, name: 'Admin email with email_verified: false', expect: 'PERMISSION_DENIED' },
  { id: 5, name: 'Shadow ghostField on donation create', expect: 'PERMISSION_DENIED' },
  { id: 6, name: 'Negative or zero valor on donation create', expect: 'PERMISSION_DENIED' },
  { id: 7, name: 'Oversized nome (>80 chars)', expect: 'PERMISSION_DENIED' },
  { id: 8, name: 'Client-forged criadoEm timestamp', expect: 'PERMISSION_DENIED' },
  { id: 9, name: 'Spoofed criadoPorUid', expect: 'PERMISSION_DENIED' },
  { id: 10, name: 'Mutate immutable criadoEm or criadoPorUid on update', expect: 'PERMISSION_DENIED' },
  { id: 11, name: 'Invalid document ID characters', expect: 'PERMISSION_DENIED' },
  { id: 12, name: 'Self-privilege escalation on /admins/{uid}', expect: 'PERMISSION_DENIED' },
  { id: 13, name: 'Public read or list on /comprovativos (PII exposure)', expect: 'PERMISSION_DENIED' },
  { id: 14, name: 'Public comprovativo create with confirmed estado or disallowed MIME type', expect: 'PERMISSION_DENIED' }
];
