import path from 'node:path';
import multer from 'multer';

// Files are held in memory only for the length of the request, then written to GridFS
// by the controller (see src/storage/gridfs.js).
const storage = multer.memoryStorage();

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIEW_FIELDS = new Set(['viewFront', 'viewLeft', 'viewRight', 'viewBack']);
const MODEL_EXTENSIONS = new Set(['.glb', '.gltf']);
const IOS_MODEL_EXTENSIONS = new Set(['.usdz']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

function extensionOf(file) {
  return path.extname(file.originalname).toLowerCase();
}

const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'image' || VIEW_FIELDS.has(file.fieldname)) {
      if (!IMAGE_TYPES.has(file.mimetype)) {
        return cb(new Error('Product image must be JPEG, PNG, WebP or GIF'));
      }
      return cb(null, true);
    }
    if (file.fieldname === 'model') {
      if (!MODEL_EXTENSIONS.has(extensionOf(file))) {
        return cb(new Error('3D model must be a .glb or .gltf file'));
      }
      return cb(null, true);
    }
    if (file.fieldname === 'modelIos') {
      if (!IOS_MODEL_EXTENSIONS.has(extensionOf(file))) {
        return cb(new Error('iPhone 3D model must be a .usdz file'));
      }
      return cb(null, true);
    }
    // A video of the product, filmed walking around it. Only the model is built from it:
    // the listing photo is a separate file and is never taken from the video.
    if (file.fieldname === 'video') {
      if (!VIDEO_TYPES.has(file.mimetype)) {
        return cb(new Error('The video must be MP4, MOV or WebM'));
      }
      return cb(null, true);
    }
    return cb(new Error(`Unexpected file field: ${file.fieldname}`));
  },
});

// image is required on create; model (GLB) and modelIos (USDZ) are optional.
export const uploadProductAssets = upload.fields([
  { name: 'image', maxCount: 1 },
  // Optional extra angles of the same product. A seller with one photo sends none of
  // these and everything behaves exactly as before.
  { name: 'viewFront', maxCount: 1 },
  { name: 'viewLeft', maxCount: 1 },
  { name: 'viewRight', maxCount: 1 },
  { name: 'viewBack', maxCount: 1 },
  { name: 'model', maxCount: 1 },
  { name: 'modelIos', maxCount: 1 },
]);

// A video is bigger than a photo, so it gets its own limit and its own field. Kept separate
// from the product assets so a large clip cannot push a product upload over its limits.
const uploadVideo = multer({
  storage,
  limits: { fileSize: 120 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname !== 'video') return cb(new Error(`Unexpected file field: ${file.fieldname}`));
    if (!VIDEO_TYPES.has(file.mimetype)) return cb(new Error('The video must be MP4, MOV or WebM'));
    return cb(null, true);
  },
});

export const uploadProductVideo = uploadVideo.single('video');
