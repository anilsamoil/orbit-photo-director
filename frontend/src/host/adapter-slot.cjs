let native;
let current;

module.exports = {
  bind(fetchImpl) {
    if (native) return;
    native = fetchImpl;
    current = fetchImpl;
  },
  call(input, init) {
    if (!current) throw new Error('installed host has no transport');
    return current(input, init);
  },
  replace(next) {
    if (!native) throw new Error('installed host has no transport');
    current = next || native;
  },
};
