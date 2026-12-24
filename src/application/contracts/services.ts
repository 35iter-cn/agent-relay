export interface ApplicationServices {
  [key: string]: (...args: any[]) => any;
}
