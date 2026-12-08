<?php
declare(strict_types=1);

function is_image_content_type(string $contentType): bool
{
    return starts_with(strtolower(trim($contentType)), 'image/');
}

function get_image_info_from_binary(string $binary): array
{
    $info = @getimagesizefromstring($binary);
    if (!is_array($info) || empty($info[0]) || empty($info[1])) {
        return [];
    }

    return [
        'width' => (int)$info[0],
        'height' => (int)$info[1],
        'mime' => strtolower((string)($info['mime'] ?? '')),
    ];
}

function constrain_image_dimensions(int $width, int $height, int $maxSide): array
{
    if ($width <= 0 || $height <= 0) {
        return [0, 0];
    }

    $scale = min(1.0, $maxSide / max($width, $height));
    return [
        max(1, (int)round($width * $scale)),
        max(1, (int)round($height * $scale)),
    ];
}

function is_animated_gif(string $binary): bool
{
    $length = strlen($binary);
    if ($length < 13) {
        return false;
    }
    $signature = substr($binary, 0, 6);
    if ($signature !== 'GIF87a' && $signature !== 'GIF89a') {
        return false;
    }

    $packed = ord($binary[10]);
    $pos = 13;
    if ($packed & 0x80) {
        $pos += 3 * (1 << (($packed & 0x07) + 1));
    }

    $frames = 0;
    while ($pos < $length) {
        $block = ord($binary[$pos]);
        if ($block === 0x3B) {
            break;
        }
        if ($block === 0x21) {
            $pos += 2;
            while ($pos < $length) {
                $size = ord($binary[$pos]);
                $pos += 1;
                if ($size === 0) {
                    break;
                }
                $pos += $size;
            }
            continue;
        }
        if ($block === 0x2C) {
            $frames += 1;
            if ($frames > 1) {
                return true;
            }
            if ($pos + 9 >= $length) {
                break;
            }
            $localPacked = ord($binary[$pos + 9]);
            $pos += 10;
            if ($localPacked & 0x80) {
                $pos += 3 * (1 << (($localPacked & 0x07) + 1));
            }
            $pos += 1; // LZW minimum code size
            while ($pos < $length) {
                $size = ord($binary[$pos]);
                $pos += 1;
                if ($size === 0) {
                    break;
                }
                $pos += $size;
            }
            continue;
        }
        break;
    }

    return false;
}

function is_animated_webp(string $binary): bool
{
    if (strlen($binary) < 16) {
        return false;
    }
    if (substr($binary, 0, 4) !== 'RIFF' || substr($binary, 8, 4) !== 'WEBP') {
        return false;
    }
    return strpos(substr($binary, 0, 64), 'ANIM') !== false;
}

/**
 * JPEGのEXIF Orientationを読む。スマホ写真は画素が横向きのまま保存され、
 * この値で回転指示だけが付いているため、再エンコード前に必ず補正する。
 */
function read_exif_orientation(string $binary): int
{
    if (!function_exists('exif_read_data')) {
        return 1;
    }
    if (strlen($binary) < 12 || substr($binary, 0, 2) !== "\xFF\xD8") {
        return 1;
    }

    $tmp = @tempnam(sys_get_temp_dir(), 'skyexif');
    if ($tmp === false) {
        return 1;
    }
    if (@file_put_contents($tmp, $binary) === false) {
        @unlink($tmp);
        return 1;
    }
    $exif = @exif_read_data($tmp);
    @unlink($tmp);

    if (!is_array($exif) || !isset($exif['Orientation'])) {
        return 1;
    }
    $orientation = (int)$exif['Orientation'];
    return ($orientation >= 1 && $orientation <= 8) ? $orientation : 1;
}

function rotate_gd_image($image, int $angle)
{
    $rotated = @imagerotate($image, $angle, 0);
    if ($rotated === false) {
        return $image;
    }
    imagedestroy($image);
    return $rotated;
}

function apply_exif_orientation($image, int $orientation)
{
    // GDはEXIFを見ないため、向きを画素に焼き込む
    switch ($orientation) {
        case 2:
            @imageflip($image, IMG_FLIP_HORIZONTAL);
            break;
        case 3:
            $image = rotate_gd_image($image, 180);
            break;
        case 4:
            @imageflip($image, IMG_FLIP_VERTICAL);
            break;
        case 5:
            $image = rotate_gd_image($image, -90);
            @imageflip($image, IMG_FLIP_HORIZONTAL);
            break;
        case 6:
            $image = rotate_gd_image($image, -90);
            break;
        case 7:
            $image = rotate_gd_image($image, -90);
            @imageflip($image, IMG_FLIP_VERTICAL);
            break;
        case 8:
            $image = rotate_gd_image($image, 90);
            break;
    }
    return $image;
}

function encode_image_as_jpeg(string $binary, int $targetWidth, int $targetHeight, int $quality, int $orientation = 1): ?string
{
    if (!extension_loaded('gd')) {
        return null;
    }

    $source = @imagecreatefromstring($binary);
    if ($source === false) {
        return null;
    }

    $source = apply_exif_orientation($source, $orientation);
    $sourceWidth = imagesx($source);
    $sourceHeight = imagesy($source);
    if ($sourceWidth <= 0 || $sourceHeight <= 0) {
        imagedestroy($source);
        return null;
    }

    $canvas = imagecreatetruecolor($targetWidth, $targetHeight);
    if ($canvas === false) {
        imagedestroy($source);
        return null;
    }

    $white = imagecolorallocate($canvas, 255, 255, 255);
    imagefilledrectangle($canvas, 0, 0, $targetWidth, $targetHeight, $white);

    $resampled = imagecopyresampled(
        $canvas,
        $source,
        0,
        0,
        0,
        0,
        $targetWidth,
        $targetHeight,
        $sourceWidth,
        $sourceHeight
    );
    imagedestroy($source);

    if ($resampled === false) {
        imagedestroy($canvas);
        return null;
    }

    ob_start();
    $ok = imagejpeg($canvas, null, max(1, min(100, $quality)));
    $output = ob_get_clean();
    imagedestroy($canvas);

    if (!$ok || !is_string($output) || $output === '') {
        return null;
    }

    return $output;
}

function encode_image_as_png(string $binary, int $targetWidth, int $targetHeight, int $compression, int $orientation = 1): ?string
{
    if (!extension_loaded('gd')) {
        return null;
    }

    $source = @imagecreatefromstring($binary);
    if ($source === false) {
        return null;
    }

    $source = apply_exif_orientation($source, $orientation);
    $sourceWidth = imagesx($source);
    $sourceHeight = imagesy($source);
    if ($sourceWidth <= 0 || $sourceHeight <= 0) {
        imagedestroy($source);
        return null;
    }

    $canvas = imagecreatetruecolor($targetWidth, $targetHeight);
    if ($canvas === false) {
        imagedestroy($source);
        return null;
    }

    imagealphablending($canvas, false);
    imagesavealpha($canvas, true);
    $transparent = imagecolorallocatealpha($canvas, 0, 0, 0, 127);
    imagefilledrectangle($canvas, 0, 0, $targetWidth, $targetHeight, $transparent);

    $resampled = imagecopyresampled(
        $canvas,
        $source,
        0,
        0,
        0,
        0,
        $targetWidth,
        $targetHeight,
        $sourceWidth,
        $sourceHeight
    );
    imagedestroy($source);

    if ($resampled === false) {
        imagedestroy($canvas);
        return null;
    }

    ob_start();
    $ok = imagepng($canvas, null, max(0, min(9, $compression)));
    $output = ob_get_clean();
    imagedestroy($canvas);

    if (!$ok || !is_string($output) || $output === '') {
        return null;
    }

    return $output;
}

function encode_image_as_webp(string $binary, int $targetWidth, int $targetHeight, int $quality, int $orientation = 1): ?string
{
    if (!extension_loaded('gd') || !function_exists('imagewebp')) {
        return null;
    }

    $source = @imagecreatefromstring($binary);
    if ($source === false) {
        return null;
    }

    $source = apply_exif_orientation($source, $orientation);
    $sourceWidth = imagesx($source);
    $sourceHeight = imagesy($source);
    if ($sourceWidth <= 0 || $sourceHeight <= 0) {
        imagedestroy($source);
        return null;
    }

    $canvas = imagecreatetruecolor($targetWidth, $targetHeight);
    if ($canvas === false) {
        imagedestroy($source);
        return null;
    }

    imagealphablending($canvas, false);
    imagesavealpha($canvas, true);
    $transparent = imagecolorallocatealpha($canvas, 0, 0, 0, 127);
    imagefilledrectangle($canvas, 0, 0, $targetWidth, $targetHeight, $transparent);

    $resampled = imagecopyresampled(
        $canvas,
        $source,
        0,
        0,
        0,
        0,
        $targetWidth,
        $targetHeight,
        $sourceWidth,
        $sourceHeight
    );
    imagedestroy($source);

    if ($resampled === false) {
        imagedestroy($canvas);
        return null;
    }

    ob_start();
    $ok = imagewebp($canvas, null, max(0, min(100, $quality)));
    $output = ob_get_clean();
    imagedestroy($canvas);

    if (!$ok || !is_string($output) || $output === '') {
        return null;
    }

    return $output;
}

function encode_image_in_format(string $binary, int $targetWidth, int $targetHeight, int $quality, int $orientation, string $format): ?string
{
    if ($format === 'png') {
        return encode_image_as_png($binary, $targetWidth, $targetHeight, 9, $orientation);
    }
    if ($format === 'webp' && function_exists('imagewebp')) {
        return encode_image_as_webp($binary, $targetWidth, $targetHeight, $quality, $orientation);
    }
    return encode_image_as_jpeg($binary, $targetWidth, $targetHeight, $quality, $orientation);
}

function image_format_content_type(string $format): string
{
    if ($format === 'png') {
        return 'image/png';
    }
    if ($format === 'webp') {
        return 'image/webp';
    }
    return 'image/jpeg';
}

function apply_4000px_limit(string $binary, int $sourceWidth, int $sourceHeight, int $sourceBytes, int $orientation = 1, string $format = 'jpeg'): ?array
{
    if ($sourceWidth <= 4000 && $sourceHeight <= 4000) {
        return null;
    }

    $baseDimensions = constrain_image_dimensions($sourceWidth, $sourceHeight, 4000);
    $qualityCandidates = $format === 'png' ? [9] : [92, 88, 84, 80, 76, 72, 68, 64];

    foreach ($qualityCandidates as $quality) {
        $encoded = encode_image_in_format($binary, $baseDimensions[0], $baseDimensions[1], $quality, $orientation, $format);
        if (!is_string($encoded) || $encoded === '') {
            continue;
        }

        return [
            'body' => $encoded,
            'contentType' => image_format_content_type($format),
            'format' => $format,
            'sourceBytes' => $sourceBytes,
            'outputBytes' => strlen($encoded),
            'sourceWidth' => $sourceWidth,
            'sourceHeight' => $sourceHeight,
            'outputWidth' => $baseDimensions[0],
            'outputHeight' => $baseDimensions[1],
            'quality' => $quality,
        ];
    }

    return null;
}

function compress_to_2mb_jpeg(string $binary, int $sourceWidth, int $sourceHeight, int $sourceBytes, int $orientation = 1, string $format = 'jpeg'): ?array
{
    if ($sourceBytes <= 2000000) {
        return null;
    }

    $baseDimensions = [$sourceWidth, $sourceHeight];
    $qualityCandidates = $format === 'png'
        ? [9]
        : [92, 88, 84, 80, 76, 72, 68, 64, 60, 56, 52, 48, 44, 40, 36, 32, 28, 24];
    $scale = 1.0;
    $minimumScale = 0.25;
    $scaleStep = 0.88;

    $best = null;
    while ($scale >= $minimumScale) {
        $targetWidth = max(1, (int)round($baseDimensions[0] * $scale));
        $targetHeight = max(1, (int)round($baseDimensions[1] * $scale));

        foreach ($qualityCandidates as $quality) {
            $encoded = encode_image_in_format($binary, $targetWidth, $targetHeight, $quality, $orientation, $format);
            if (!is_string($encoded) || $encoded === '') {
                continue;
            }

            $encodedBytes = strlen($encoded);
            $candidate = [
                'body' => $encoded,
                'contentType' => image_format_content_type($format),
                'format' => $format,
                'sourceBytes' => $sourceBytes,
                'outputBytes' => $encodedBytes,
                'sourceWidth' => $sourceWidth,
                'sourceHeight' => $sourceHeight,
                'outputWidth' => $targetWidth,
                'outputHeight' => $targetHeight,
                'quality' => $quality,
            ];

            if ($best === null || $candidate['outputBytes'] < $best['outputBytes']) {
                $best = $candidate;
            }

            if ($encodedBytes <= 2000000) {
                return $candidate;
            }
        }

        $scale *= $scaleStep;
    }

    return $best;
}

function process_upload_blob_image(string $binary, string $contentType): ?array
{
    if (!is_image_content_type($contentType)) {
        return null;
    }

    $info = get_image_info_from_binary($binary);
    if (empty($info)) {
        return null;
    }

    $orientation = read_exif_orientation($binary);
    $originalBytes = strlen($binary);
    $originalWidth = (int)$info['width'];
    $originalHeight = (int)$info['height'];
    // Orientation 5〜8 は表示時に縦横が入れ替わる。以降の寸法計算は表示後の向きで行う。
    if ($orientation >= 5 && $orientation <= 8) {
        [$originalWidth, $originalHeight] = [$originalHeight, $originalWidth];
    }

    $mime = (string)($info['mime'] ?? '');
    $animated = ($mime === 'image/gif' && is_animated_gif($binary))
        || ($mime === 'image/webp' && is_animated_webp($binary));
    if ($animated && ($originalWidth > 4000 || $originalHeight > 4000 || $originalBytes > 2000000)) {
        return [
            'error' => 'AnimatedImageTooLarge',
            'message' => 'アニメーションGIF/WebPは2MB以下・4000px以下にしてください。',
        ];
    }

    if ($originalWidth <= 4000 && $originalHeight <= 4000 && $originalBytes <= 2000000) {
        return null;
    }

    // 透過を保てる形式は透過対応フォーマットで再エンコードする
    $format = 'jpeg';
    if ($mime === 'image/png' || $mime === 'image/gif') {
        $format = 'png';
    } elseif ($mime === 'image/webp' && function_exists('imagewebp')) {
        $format = 'webp';
    }

    $stage1 = apply_4000px_limit($binary, $originalWidth, $originalHeight, $originalBytes, $orientation, $format);
    $workingBinary = is_array($stage1) ? (string)$stage1['body'] : $binary;
    $workingInfo = is_array($stage1)
        ? ['width' => (int)$stage1['outputWidth'], 'height' => (int)$stage1['outputHeight']]
        : ['width' => $originalWidth, 'height' => $originalHeight];
    // stage1 の出力は向き補正済み（EXIFなし）なので、以降は補正不要
    $workingOrientation = is_array($stage1) ? 1 : $orientation;
    $workingFormat = is_array($stage1) ? (string)($stage1['format'] ?? $format) : $format;

    $stage2 = compress_to_2mb_jpeg(
        $workingBinary,
        (int)$workingInfo['width'],
        (int)$workingInfo['height'],
        strlen($workingBinary),
        $workingOrientation,
        $workingFormat
    );

    if (is_array($stage2)) {
        $stage2['sourceBytes'] = $originalBytes;
        $stage2['sourceWidth'] = $originalWidth;
        $stage2['sourceHeight'] = $originalHeight;
        return $stage2;
    }

    if (is_array($stage1)) {
        return $stage1;
    }

    return null;
}