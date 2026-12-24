/** Minimal Gemini generateContent client (Node built-in fetch, no new dependency). */
export function geminiModel(apiKey: string, model = 'gemini-3.5-flash') {
  return async (prompt: string, signal: AbortSignal): Promise<string> => {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
        signal,
      },
    );
    // Status only: provider error bodies are never logged or stored.
    if (!res.ok) throw new Error(`gemini_http_${res.status}`);
    const body = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    };
    const parts = body.candidates?.[0]?.content?.parts ?? [];
    return parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('');
  };
}
