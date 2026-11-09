const GIB = 1024 ** 3;

export function amount(bytes: number): string {
  return (bytes / GIB).toFixed(1);
}

export function gib(bytes: number): string {
  return `${amount(bytes)} GiB`;
}
