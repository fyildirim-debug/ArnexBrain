/**
 * Vault record types. All fields are stored encrypted; `kind` only decides how a field is
 * shown in the panel/MCP (masked or not, multi-line or not).
 */
export type FieldKind = 'text' | 'secret' | 'multiline' | 'secret_multiline' | 'url' | 'email' | 'phone' | 'date' | 'number' | 'totp';

export interface VaultField {
  key: string;
  label: string;
  kind: FieldKind;
  required?: boolean;
  hint?: string;
}

export interface VaultType {
  key: string;
  label: string;
  description: string;
  fields: VaultField[];
  /** field shown under the title in the list (cannot be secret) */
  subtitle?: string;
}

const t = (key: string, label: string, kind: FieldKind = 'text', extra: Partial<VaultField> = {}): VaultField => ({ key, label, kind, ...extra });

export const VAULT_TYPES: VaultType[] = [
  { key: 'password', label: 'Password', description: 'Site / app login', subtitle: 'username',
    fields: [t('site', 'Site', 'url'), t('username', 'Username', 'text', { required: true }), t('password', 'Password', 'secret', { required: true }), t('totp', '2FA (TOTP) secret', 'totp', { hint: 'otpauth secret; the code is generated automatically' })] },
  { key: 'api_key', label: 'API key', description: 'Service key and its scope', subtitle: 'service',
    fields: [t('service', 'Service', 'text', { required: true }), t('key', 'Key', 'secret', { required: true }), t('secret', 'Secret key', 'secret', { hint: 'if any (key/secret pairs)' }), t('endpoint', 'API URL', 'url'), t('scopes', 'Scopes')] },
  { key: 'token', label: 'Token', description: 'Bearer / JWT / personal access token', subtitle: 'service',
    fields: [t('service', 'Service', 'text', { required: true }), t('token', 'Token', 'secret', { required: true }), t('kind', 'Kind', 'text', { hint: 'bearer, jwt, pat…' }), t('refresh', 'Refresh token', 'secret')] },
  { key: 'session', label: 'Session', description: 'Session id / secret', subtitle: 'service',
    fields: [t('service', 'Service', 'text', { required: true }), t('sessionId', 'Session id', 'text'), t('secret', 'Session secret', 'secret', { required: true }), t('userAgent', 'User-Agent')] },
  { key: 'cookie', label: 'Cookie', description: 'Browser cookie', subtitle: 'domain',
    fields: [t('domain', 'Domain', 'text', { required: true }), t('name', 'Name', 'text', { required: true }), t('value', 'Value', 'secret', { required: true }), t('path', 'Path'), t('flags', 'Flags', 'text', { hint: 'Secure; HttpOnly; SameSite=Lax' })] },
  { key: 'oauth_client', label: 'OAuth client', description: 'client id / secret / redirect', subtitle: 'provider',
    fields: [t('provider', 'Provider', 'text', { required: true }), t('clientId', 'Client id', 'text', { required: true }), t('clientSecret', 'Client secret', 'secret'), t('redirectUri', 'Redirect URI', 'url'), t('scopes', 'Scopes')] },
  { key: 'ssh_key', label: 'SSH key', description: 'Private/public key pair', subtitle: 'host',
    fields: [t('host', 'Host'), t('user', 'User'), t('privateKey', 'Private key', 'secret_multiline', { required: true }), t('publicKey', 'Public key', 'multiline'), t('passphrase', 'Passphrase', 'secret')] },
  { key: 'certificate', label: 'Certificate', description: 'PEM certificate + key', subtitle: 'domain',
    fields: [t('domain', 'Domain name', 'text', { required: true }), t('cert', 'Certificate (PEM)', 'multiline'), t('privateKey', 'Private key (PEM)', 'secret_multiline'), t('chain', 'Chain (PEM)', 'multiline'), t('issuer', 'Issuer')] },
  { key: 'database', label: 'Database', description: 'Connection details', subtitle: 'host',
    fields: [t('engine', 'Engine', 'text', { hint: 'postgres, mysql, mongo…' }), t('host', 'Host', 'text', { required: true }), t('port', 'Port', 'number'), t('database', 'Database'), t('user', 'User'), t('password', 'Password', 'secret'), t('uri', 'Connection URI', 'secret')] },
  { key: 'server', label: 'Server', description: 'SSH / RDP access', subtitle: 'host',
    fields: [t('host', 'Host / IP', 'text', { required: true }), t('port', 'Port', 'number'), t('user', 'User'), t('password', 'Password', 'secret'), t('privateKey', 'Private key', 'secret_multiline'), t('provider', 'Provider')] },
  { key: 'wifi', label: 'Wi-Fi', description: 'Network name and password', subtitle: 'ssid',
    fields: [t('ssid', 'SSID', 'text', { required: true }), t('password', 'Password', 'secret', { required: true }), t('security', 'Security', 'text', { hint: 'WPA2, WPA3…' })] },
  { key: 'card', label: 'Card', description: 'Credit / debit card', subtitle: 'bank',
    fields: [t('holder', 'Cardholder', 'text', { required: true }), t('number', 'Card number', 'secret', { required: true }), t('expiry', 'Expiry', 'text', { hint: 'MM/YY' }), t('cvv', 'CVV', 'secret'), t('bank', 'Bank'), t('pin', 'PIN', 'secret')] },
  { key: 'bank', label: 'Bank account', description: 'IBAN / account number', subtitle: 'bank',
    fields: [t('bank', 'Bank', 'text', { required: true }), t('holder', 'Account holder'), t('iban', 'IBAN', 'secret', { required: true }), t('accountNo', 'Account no.', 'secret'), t('swift', 'SWIFT / BIC'), t('branch', 'Branch')] },
  { key: 'identity', label: 'Identity', description: 'ID card / passport / driving licence', subtitle: 'fullName',
    fields: [t('fullName', 'Full name', 'text', { required: true }), t('idNumber', 'Number', 'secret', { required: true }), t('birthDate', 'Date of birth', 'date'), t('issuedBy', 'Issuing authority'), t('issueDate', 'Date of issue', 'date'), t('nationality', 'Nationality')] },
  { key: 'license', label: 'License', description: 'Software license key', subtitle: 'product',
    fields: [t('product', 'Product', 'text', { required: true }), t('key', 'License key', 'secret', { required: true }), t('email', 'Registered email', 'email'), t('seats', 'Seats', 'number'), t('version', 'Version')] },
  { key: 'address', label: 'Address', description: 'Postal / delivery address', subtitle: 'city',
    fields: [t('recipient', 'Recipient', 'text', { required: true }), t('line1', 'Address line 1', 'text', { required: true }), t('line2', 'Address line 2'), t('district', 'District'), t('city', 'City'), t('postal', 'Postal code'), t('country', 'Country'), t('phone', 'Phone', 'phone')] },
  { key: 'contact', label: 'Contact', description: 'Contact details', subtitle: 'company',
    fields: [t('name', 'Name', 'text', { required: true }), t('email', 'Email', 'email'), t('phone', 'Phone', 'phone'), t('company', 'Company'), t('role', 'Role')] },
  { key: 'email_account', label: 'Email account', description: 'Mailbox + IMAP/SMTP', subtitle: 'address',
    fields: [t('address', 'Address', 'email', { required: true }), t('password', 'Password', 'secret', { required: true }), t('imap', 'IMAP server'), t('smtp', 'SMTP server'), t('appPassword', 'App password', 'secret')] },
  { key: 'domain', label: 'Domain name', description: 'Registration and panel details', subtitle: 'registrar',
    fields: [t('domain', 'Domain name', 'text', { required: true }), t('registrar', 'Registrar'), t('renewsAt', 'Renewal date', 'date'), t('nameservers', 'Nameservers', 'multiline'), t('panelUser', 'Panel user'), t('panelPassword', 'Panel password', 'secret')] },
  { key: 'webhook', label: 'Webhook', description: 'URL + signing secret', subtitle: 'service',
    fields: [t('service', 'Service', 'text', { required: true }), t('url', 'URL', 'url', { required: true }), t('secret', 'Signing secret', 'secret'), t('events', 'Events')] },
  { key: 'env', label: 'Env file', description: '.env contents', subtitle: 'project',
    fields: [t('project', 'Project', 'text', { required: true }), t('content', 'Content', 'secret_multiline', { required: true })] },
  { key: 'recovery_codes', label: 'Recovery codes', description: '2FA backup codes', subtitle: 'service',
    fields: [t('service', 'Service', 'text', { required: true }), t('codes', 'Codes', 'secret_multiline', { required: true })] },
  { key: 'note', label: 'Secure note', description: 'Encrypted free text',
    fields: [t('content', 'Content', 'secret_multiline', { required: true })] },
  { key: 'other', label: 'Other', description: 'Free-form field / value',
    fields: [t('value', 'Value', 'secret'), t('extra', 'Extra info', 'multiline')] },
];

export const VAULT_TYPE_MAP = new Map(VAULT_TYPES.map((v) => [v.key, v]));
export const isSecretKind = (k: FieldKind) => k === 'secret' || k === 'secret_multiline' || k === 'totp';
