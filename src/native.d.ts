declare module 'fs-native-extensions' {
  const locks: { tryLock(fd: number): boolean; unlock(fd: number): void };
  export default locks;
}
