// Minimal Firestore stub used only by Node unit tests via register-loader.mjs.
export const doc = (...parts) => ({ path: parts.slice(1).join("/") });
export const collection = (...parts) => ({ path: parts.slice(1).join("/") });
export const query = (ref, ...clauses) => ({ ref, clauses });
export const where = (field, op, value) => ({ field, op, value });
export const documentId = () => "__name__";
export const increment = (n) => ({ __increment: n });
export const serverTimestamp = () => ({ __serverTimestamp: true });
export const Timestamp = {
  fromMillis: (ms) => ({ toMillis: () => ms })
};
export const getDoc = async () => ({ exists: () => false, data: () => undefined });
export const getDocs = async () => ({ docs: [] });
export const setDoc = async () => {};
export const updateDoc = async () => {};
export const deleteDoc = async () => {};
export const onSnapshot = () => () => {};
export const writeBatch = () => ({
  set() {},
  update() {},
  delete() {},
  commit: async () => {}
});
