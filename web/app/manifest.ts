import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Verbatim Arena",
    short_name: "Verbatim",
    description: "Real-time AI speech & fact verification pinned to exact quotes.",
    start_url: "/",
    display: "standalone",
    background_color: "#F4F7F2",
    theme_color: "#223D30",
    icons: [
      {
        src: "/icon.png",
        sizes: "512x512",
        type: "image/png",
      },
      {
        src: "/apple-icon.png",
        sizes: "180x180",
        type: "image/png",
      },
      {
        src: "/favicon.ico",
        sizes: "48x48",
        type: "image/x-icon",
      },
    ],
  };
}
