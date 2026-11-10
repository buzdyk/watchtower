// A probability as a whole percent, rounded down: 0.799 gives 79, so a value under a threshold of 0.8 never shows
// 80. A round to six decimals first removes the float error, so 0.29 gives 29 and not 28.
export const floorPercent = (p: number) => Math.floor(Math.round(p * 1e6) / 1e4);
