import { z } from "zod";
import { isDocx } from "./docx.js";
import { supportsImageText } from "./describe-image.js";
import type { FileObject } from "../db/schema.js";

export function isReviewableUpload(file: Pick<FileObject, "mime" | "name" | "size">): boolean {
  return file.mime === "application/pdf" || isDocx(file) || supportsImageText(file.mime, file.size);
}

export function splitUploadName(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1
    ? { stem: name.slice(0, dot), extension: name.slice(dot) }
    : { stem: name, extension: "" };
}

export const reviewStem = z.string().trim().min(1).max(512)
  .refine((value) => !/[<>:"/\\|?*]/u.test(value) && [...value].every((character) => character.charCodeAt(0) >= 32))
  .refine((value) => !value.endsWith("."));

export function reviewedName(stem: string, originalName: string) {
  const { extension } = splitUploadName(originalName);
  return extension && stem.toLowerCase().endsWith(extension.toLowerCase())
    ? stem.slice(0, -extension.length) + extension
    : stem + extension;
}
