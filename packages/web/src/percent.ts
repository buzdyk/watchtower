// A probability as a whole percent, rounded down: 0.799 gives 79. A round to six decimals first removes the float
// error, so 0.29 gives 29 and not 28. Thus a value less than 0.000001 under a threshold can show the threshold, for
// example 0.7999996 gives 80. A caller that must not show the threshold limits the percent.
export const floorPercent = (p: number) => Math.floor(Math.round(p * 1e6) / 1e4);
