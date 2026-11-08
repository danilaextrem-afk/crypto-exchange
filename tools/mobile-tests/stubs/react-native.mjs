// The parts of react-native that the tested services touch.
export const Platform = { OS: 'ios', select: (o) => (o.ios ?? o.default) };
export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
