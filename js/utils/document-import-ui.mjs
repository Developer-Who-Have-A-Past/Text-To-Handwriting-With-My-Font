import { extractText } from './document-import.mjs';

const MESSAGES = {
  UNSUPPORTED: 'This file type is not supported. Use .txt, .docx, .doc or .pdf.',
  TOO_BIG: 'That file is too big (limit 25 MB).',
  EMPTY: 'No text found in that file.',
  NO_TEXT:
    'No text found in that PDF. It is probably a scan (pictures of text), which can’t be read here.',
  BAD_DOCX: 'Could not read that .docx file. Is it damaged?',
  BAD_DOC: 'Could not read that .doc file. Try saving it as .docx and upload again.',
  OLD_DOC:
    'This is a very old Word format (Word 6/95). Please save it as .docx and upload again.',
  ENCRYPTED: 'This file is password protected. Remove the password and try again.',
  PDF_LIB:
    'Could not load the PDF reader (needs internet the first time). Check your connection and try again.'
};

const escapeHtml = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function initDocumentImport() {
  const input = document.querySelector('#doc-file');
  const status = document.querySelector('#doc-status');
  const paper = document.querySelector('.page-a .paper-content');

  const say = (msg, kind) => {
    status.textContent = msg;
    status.dataset.kind = kind || '';
  };

  input.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    say(`Reading ${file.name}…`, 'busy');
    try {
      const text = await extractText(file, (p, n) =>
        say(`Reading ${file.name}… page ${p} of ${n}`, 'busy')
      );
      paper.innerHTML = escapeHtml(text).replace(/\n/g, '<br/>');
      paper.scrollTop = 0;
      const pages = Math.max(1, Math.round(text.length / 1800));
      say(
        `Loaded ${text.length.toLocaleString()} characters from ${file.name}` +
          (pages > 1 ? ` (about ${pages} pages of handwriting).` : '.') +
          ' You can still edit the text.',
        'ok'
      );
    } catch (err) {
      console.error(err);
      say(MESSAGES[err.message] || 'Could not read that file.', 'error');
    }
    input.value = ''; // allows picking the same file again
  });
}
