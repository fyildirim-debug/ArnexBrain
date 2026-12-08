/**
 * Search hints for the built-in skill tools (vault, knowledge/memory, web, image): the words a user
 * says when asking for that job (everyday wording, synonyms, Turkish and English). They only feed the ranking of
 * the tool finder (brain_route); they are not shown to the client. The hints of package skills live in the
 * `keywords` field of their own `skill.json` files.
 *
 * A hint is written from what the tool does, not copied from the measurement questions: the measurement
 * (eval/route-cases.json) exists to see whether the hints generalise.
 */
export const BUILTIN_KEYWORDS: Record<string, string[]> = {
  vault_search: ['şifremi bul', 'parolamı bul', 'anahtar kasada var mı', 'kasada ara', 'hesap bilgisi nerede', 'find my password', 'find my api key', 'search the vault', 'do I have a token for', 'is the key in the vault', 'where are the account details'],
  vault_get: ['kasa kaydını göster', 'kaydın ayrıntısı', 'kayıt bilgileri', 'show vault entry', 'entry details', 'vault entry info'],
  vault_reveal: ['şifreyi göster', 'parolayı ver', 'gizli değeri aç', '2fa kodu', 'totp kodu', 'doğrulama kodunu ver', 'show my password', 'reveal the secret', 'give me the 2fa code', 'totp code', 'verification code'],
  vault_create: ['kasaya ekle', 'yeni şifre kaydet', 'api anahtarı ekle', 'yeni hesap kaydı', 'parolayı sakla', 'save this password', 'add an api key to the vault', 'store credentials', 'add to the vault', 'new account entry'],
  vault_update: ['kasa kaydını güncelle', 'şifreyi değiştir', 'kaydın notunu değiştir', 'host bilgisini güncelle', 'update vault entry', 'change stored password', 'change the note on the entry', 'update the host'],
  vault_delete: ['kasadan sil', 'kaydı kasadan kaldır', 'eski şifre kaydını sil', 'delete from vault', 'remove credential', 'delete the old password entry'],
  vault_projects: ['kasadaki projeler', 'hangi projeler için kayıt var', 'kasa kategorileri', 'vault projects', 'which projects have credentials', 'vault categories'],
  vault_types: ['kayıt tipleri', 'hangi tür kayıt açabilirim', 'tipin alanları', 'vault entry types', 'what kind of entry can I create', 'fields of a type'],
  knowledge_search: ['belge ara', 'not ara', 'skill belgesi bul', 'hangi belgeler var', 'search documents', 'find a note', 'find a skill document', 'which documents exist'],
  knowledge_read: ['belgeyi aç', 'belgeyi oku', 'notun tamamı', 'skill belgesini göster', 'open the document', 'read the note', 'the full note', 'show the skill document'],
  knowledge_memory_process: ['bu konuşmayı hafızaya işle', 'öğrendiklerini kaydet', 'konuşmadan çıkar ve kaydet', 'bunu unutma', 'process this into memory', 'remember this conversation', 'save what you learned', 'extract facts from the conversation and save them'],
  knowledge_memory_ask: ['ne hatırlıyorsun', 'ne karar vermiştik', 'hafızaya sor', 'daha önce ne konuşmuştuk', 'hakkında ne biliyorsun', 'what do you remember', 'what did we decide', 'what do you know about', 'ask memory', 'what did we talk about before'],
  knowledge_memory_context: ['görev için bağlam topla', 'ilgili hafıza kayıtlarını getir', 'bağlam derle', 'gather context from memory', 'fetch the relevant memory entries', 'compile context for the task'],
  knowledge_memory_save: ['bunu hatırla', 'hafızaya yaz', 'bunu unutma', 'not al', 'kalıcı olarak kaydet', 'remember that', 'save this to memory', 'note this down', 'do not forget this', 'save permanently'],
  knowledge_memory_update: ['hafıza kaydını düzelt', 'bu bilgi değişti', 'kaydı güncelle', 'yanlış hatırlıyorsun düzelt', 'update the memory', 'correct that record', 'this information changed', 'you remember it wrong'],
  knowledge_memory_delete: ['hafızadan sil', 'bunu unut', 'kaydı kaldır', 'artık doğru değil sil', 'forget that', 'delete the memory', 'remove the entry', 'no longer true'],
  knowledge_memory_retire: ['sistemi kapattık', 'artık kullanmıyoruz', 'kaldırdık pasife al', 'yerine başkasına geçtik', 'kayıtlarını pasif yap', 'we shut it down', 'mark as retired', 'we no longer use it', 'we replaced it with something else', 'retire its entries', 'decommissioned'],
  knowledge_memory_list: ['hafızada ne var', 'neyi hatırlıyorsun', 'son kayıtlar', 'dün ne kaydettik', 'hafıza kayıtlarını listele', 'list memories', 'what did we save', 'what is in memory', 'latest entries', 'what did we save yesterday'],
  knowledge_rule_add: ['bundan sonra hep böyle yap', 'kural ekle', 'her zaman şöyle yaz', 'şunu asla yapma', 'çalışma kuralı', 'from now on always', 'add a rule', 'never do this', 'always write it this way', 'working rule'],
  knowledge_update: ['belgeyi güncelle', 'notu düzenle', 'skill belgesini değiştir', 'update the document', 'edit the note', 'change the skill document'],
  knowledge_delete: ['belgeyi sil', 'notu kaldır', 'delete the document', 'remove the note'],
  knowledge_install: ['claude code\'a kur', 'codex\'e kur', 'yetenekleri kur', 'claude.md yaz', 'agents.md güncelle', 'kurulum planı', 'install the skills', 'set up claude code', 'install into codex', 'write claude.md', 'update agents.md', 'install plan'],
  knowledge_verify: ['kurulumu doğrula', 'kurulum güncel mi', 'manifesti gönder', 'verify the install', 'is the install up to date', 'send the manifest'],
  web_read: ['sayfayı oku', 'bu linki aç', 'siteden içerik çek', 'makaleyi getir', 'web sayfasını özetle', 'adresin içeriği', 'read this page', 'fetch the url', 'scrape the article', 'open this link', 'summarise the web page', 'content of the address'],
  image_generate: ['görsel üret', 'resim çiz', 'logo yap', 'afiş hazırla', 'kapak görseli', 'ikon üret', 'generate an image', 'draw a picture', 'make a logo', 'design a poster', 'cover image', 'create an icon'],
  image_edit: ['görseli düzenle', 'resmi değiştir', 'şunu ekle çıkar', 'yeni sürüm oluştur', 'edit the image', 'modify the picture', 'add or remove this', 'create a new version'],
  image_revise: ['görseli yerinde güncelle', 'aynı adreste değiştir', 'resmi düzelt', 'update the image in place', 'replace it at the same address', 'fix the picture'],
  image_remove_background: ['arka planı sil', 'arka planı kaldır', 'şeffaf png', 'dekupe et', 'remove background', 'transparent png', 'cut out the subject'],
  image_import: ['görseli içe aktar', 'bu resmi galeriye al', 'linkteki görseli ekle', 'import an image', 'add this picture to the gallery', 'add the image from the link'],
  image_show: ['görseli göster', 'görsel bilgisi', 'sürüm geçmişi', 'show the image', 'image info', 'version history'],
  image_presets: ['görsel şablonları', 'hangi şablonlar var', 'hazır kalıplar', 'image presets', 'list templates', 'which presets exist', 'ready-made styles'],
  image_preset: ['şablon ayrıntısı', 'şablon ne ekliyor', 'preset details', 'what does the preset add'],
  image_undo: ['görseli geri getir', 'önceki sürüme dön', 'silinen resmi kurtar', 'undo image edit', 'restore image', 'go back to the previous version', 'recover a deleted picture'],
  image_job: ['görsel işi bitti mi', 'üretim durumu', 'iş kimliği sorgula', 'image job status', 'is the image job done', 'generation status', 'look up a job id'],
  image_status: ['chatgpt girişi var mı', 'görsel kotası', 'codex kullanımı', 'kalan görsel hakkı', 'image quota', 'login status', 'is chatgpt logged in', 'codex usage', 'remaining image allowance'],
  image_list: ['görsellerimi listele', 'galeri', 'ürettiğim resimler', 'son görseller', 'list my images', 'gallery', 'pictures I generated', 'latest images'],
  image_pin: ['görseli sabitle', 'silinmesin', 'kalıcı yap', 'pin the image', 'keep forever', 'do not delete it'],
  image_delete: ['görseli sil', 'resmi galeriden kaldır', 'delete the image', 'remove the picture from the gallery'],
};
