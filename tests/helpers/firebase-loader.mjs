const stubUrl = new URL("./firebase-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (/^https:\/\/www\.gstatic\.com\/firebasejs\//.test(specifier)) {
    return { url: stubUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
