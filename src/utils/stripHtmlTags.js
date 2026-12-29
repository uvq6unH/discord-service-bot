export function stripHtmlTags(input) {
  let text = String(input ?? '');
  let prev;
  do {
    prev = text;
    text = text.replace(/<[^>]+>/g, '');
  } while (text !== prev);
  return text;
}
