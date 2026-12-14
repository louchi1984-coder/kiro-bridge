// Hide complete internal receipt lines only at the client output boundary.
// Kiro's native history is left intact; quoted and fenced examples stay visible.
export class SteeringReceipts {
  constructor() { this.pending = ''; this.passing = false; this.fence = undefined; }
  push(text) {
    let output = '';
    for (const part of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      const end = part.endsWith('\n');
      if (this.passing) output += part;
      else {
        this.pending += part;
        if (end) output += this.line();
        else if (!this.possibleControl()) { output += this.pending; this.pending = ''; this.passing = true; }
      }
      if (end) this.passing = false;
    }
    return output;
  }
  possibleControl() {
    if (/^ {0,3}$/.test(this.pending) || /^ {0,3}(`{1,2}|~{1,2})$/.test(this.pending) || /^ {0,3}(`{3,}|~{3,})/.test(this.pending)) return true;
    if (this.fence) return false;
    const colon = '[STEERING:';
    if (colon.startsWith(this.pending) || this.pending.startsWith(colon)) return true;
    const prefix = '[STEERING steer-';
    if (prefix.startsWith(this.pending)) return true;
    if (this.pending.startsWith(prefix)) {
      const rest = this.pending.slice(prefix.length);
      return /^[a-f0-9]{0,32}$/.test(rest) || /^(?:[a-f0-9]{8}|[a-f0-9]{32})(?::|\])/.test(rest);
    }
    return false;
  }
  line() {
    const text = this.pending; this.pending = '';
    const fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n?$/.exec(text);
    if (this.fence) {
      if (fence && fence[1][0] === this.fence[0] && fence[1].length >= this.fence.length && !fence[2].trim()) this.fence = undefined;
      return text;
    }
    if (fence && (fence[1][0] !== '`' || !fence[2].includes('`'))) { this.fence = fence[1]; return text; }
    const receipt = /^\[STEERING(?: steer-(?:[a-f0-9]{8}|[a-f0-9]{32})(?::[^\r\n]*)?|:[^\r\n]*)\][ \t]*\r?\n?$/.test(text);
    return receipt ? '' : text;
  }
  flush() {
    if (!this.pending) return '';
    this.passing = true;
    return this.line();
  }
}
