export function removeLastCharacter(value: string): string {
  return Array.from(value).slice(0, -1).join('');
}

export function limitInput(value: string, maxLength: number): string {
  const limited = value.slice(0, maxLength);
  const last = limited.charCodeAt(limited.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? limited.slice(0, -1) : limited;
}
