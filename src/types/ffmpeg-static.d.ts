// ffmpeg-static ships a static ffmpeg binary and exports its absolute path as the
// default export (or null on an unsupported platform). It has no bundled types.
declare module "ffmpeg-static" {
  const ffmpegPath: string | null;
  export default ffmpegPath;
}
