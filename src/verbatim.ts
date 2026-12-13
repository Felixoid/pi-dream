import type { Transcript } from "./transcripts.ts";

export const VERBATIM_WORDS = 12;

function words(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];
}

/** 53-bit string hash (cyrb53); collisions are negligible at transcript sizes. */
function hash(text: string): number {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function gramList(text: string): string[] {
	const list = words(text);
	const grams: string[] = [];
	for (let i = 0; i + VERBATIM_WORDS <= list.length; i++) grams.push(list.slice(i, i + VERBATIM_WORDS).join(" "));
	return grams;
}

/** Finds a run of VERBATIM_WORDS words shared with a transcript, unless the run is already in an approved note. */
export class VerbatimCheck {
	private readonly transcriptGrams: Set<number>;
	private readonly noteGrams: Set<number>;

	constructor(transcripts: Transcript[], noteTexts: string[]) {
		this.transcriptGrams = new Set(transcripts.flatMap((t) => gramList(t.text).map(hash)));
		this.noteGrams = new Set(gramList(noteTexts.join("\n")).map(hash));
	}

	find(text: string): string | undefined {
		return gramList(text).find((gram) => {
			const h = hash(gram);
			return this.transcriptGrams.has(h) && !this.noteGrams.has(h);
		});
	}
}
