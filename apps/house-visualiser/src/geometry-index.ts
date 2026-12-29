export const upperIndex = (axis: 0 | 1) => (axis === 0 ? 2 : 3);
export const indexed = <T>(values: ArrayLike<T>, index: number) => {
  const value = values[index];
  if (value === undefined) {
    throw new RangeError(`Missing element at index ${index}`);
  }
  return value;
};
