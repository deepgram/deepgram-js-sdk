import { toContentDisposition } from "../../src/core/file/index";

/**
 * Edge cases for the RFC 5987 / RFC 8187 `Content-Disposition` builder that the 2026-12-08 regen added to
 * `src/core/file/file.ts`. Hand-written, because `tests/unit/file/file.test.ts` is generator-owned and is
 * overwritten on every regen.
 */
describe("toContentDisposition edge cases", () => {
    it("never emits a raw CR or LF, so a filename cannot inject a header or parameter", () => {
        const header = toContentDisposition("a\r\nX-Injected: 1.txt");
        expect(header).not.toMatch(/[\r\n]/);
        expect(header).toBe(
            "attachment; filename=\"a__X-Injected: 1.txt\"; filename*=UTF-8''a%0D%0AX-Injected%3A%201.txt",
        );
        expect(() => new Headers().set("Content-Disposition", header)).not.toThrow();
    });

    it("keeps CR and LF out of the fallback when the name is also non-ASCII", () => {
        expect(toContentDisposition("é\r\n.txt")).toBe(
            "attachment; filename=\"___.txt\"; filename*=UTF-8''%C3%A9%0D%0A.txt",
        );
    });

    it("percent-encodes ' ( ) * in filename* (RFC 8187 attr-char excludes them from the unreserved set encodeURIComponent keeps)", () => {
        expect(toContentDisposition("é's (v1)*.txt")).toBe(
            "attachment; filename=\"_'s (v1)*.txt\"; filename*=UTF-8''%C3%A9%27s%20%28v1%29%2A.txt",
        );
    });

    it("leaves ASCII names with ' ( ) * and ; untouched (no filename*)", () => {
        expect(toContentDisposition("it's (v1)*; final.txt")).toBe('attachment; filename="it\'s (v1)*; final.txt"');
    });
});
