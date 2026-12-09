/** Helpers for formatting Deepgram Flux TTS text controls. */
export type TextBuilderTarget = "batch" | "websocket";
export interface TextBuilderBuildOptions { target?: TextBuilderTarget }

/** Build TTS text with pronunciation and pause controls. */
export class TextBuilder {
  private parts: Array<{ kind: "text" | "pronunciation" | "pause"; value: string; ipa?: string }> = [];

  text(value: string): this {
    this.parts.push({ kind: "text", value });
    return this;
  }

  pronunciation(word: string, ipa: string): this {
    if (!word.trim() || !ipa.trim()) throw new Error("word and IPA must not be empty");
    this.parts.push({ kind: "pronunciation", value: word, ipa });
    return this;
  }

  pause(milliseconds: number): this {
    if (!Number.isInteger(milliseconds) || milliseconds < 500 || milliseconds > 3000 || milliseconds % 100 !== 0) {
      throw new RangeError("pause must be 500–3000 ms in 100 ms increments");
    }
    this.parts.push({ kind: "pause", value: String(milliseconds) });
    return this;
  }

  /** Convert SSML with <speak>, IPA <phoneme>, and millisecond <break> tags. */
  fromSSML(ssml: string): this {
    const pattern = /<phoneme\b([^>]*)>(.*?)<\/phoneme>|<break\s+time=["'](\d+)ms["']\s*\/>|<[^>]+>/gis;
    let last = 0;

    for (const match of ssml.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (index > last) this.text(ssml.slice(last, index));

      if (match[3]) {
        this.pause(Number(match[3]));
      } else if (match[1] !== undefined) {
        const alphabet = /\balphabet=["']ipa["']/i.test(match[1]);
        const phonetic = /\bph=["']([^"']+)["']/i.exec(match[1]);
        if (!alphabet || !phonetic) throw new Error("Only IPA phoneme tags with a ph attribute are supported.");
        this.pronunciation(match[2].replace(/<[^>]+>/g, ""), phonetic[1]);
      } else if (!/^<\/?speak\s*>$/i.test(match[0])) {
        throw new Error("Unsupported SSML tag: " + match[0]);
      }

      last = index + match[0].length;
    }

    if (last < ssml.length) this.text(ssml.slice(last));
    return this;
  }

  build(options: TextBuilderBuildOptions = {}): string {
    const target = options.target ?? "batch";
    if (target === "websocket" && this.parts.some((part) => part.kind === "pause")) {
      throw new Error("Pause controls are batch TTS only.");
    }

    return this.parts.map((part) => {
      if (part.kind === "text") return part.value;
      if (part.kind === "pause") return "\\{pause:" + part.value + "ms\\}";
      const control = JSON.stringify({ word: part.value, pronounce: part.ipa });
      // Deepgram's control syntax escapes both braces, not the JSON string delimiters.
      return "\\" + control.slice(0, -1) + "\\}";
    }).join("");
  }
}

export function addPronunciation(word: string, ipa: string): string {
  return new TextBuilder().pronunciation(word, ipa).build();
}

export function ssmlToDeepgram(ssml: string, options: TextBuilderBuildOptions = {}): string {
  return new TextBuilder().fromSSML(ssml).build(options);
}
