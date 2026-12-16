use tauri::{image::Image, AppHandle};

use crate::MAIN_TRAY_ID;

// Derive the marked icon from the selected app artwork so both icon variants
// keep their shape and the unmarked image can be restored byte for byte.
fn unread_icon(base: &Image<'_>) -> Image<'static> {
    let (width, height) = (base.width(), base.height());
    let mut rgba = base.rgba().to_vec();
    let size = width.min(height) as f32;
    let center = (width as f32 - 0.23 * size, 0.23 * size);

    for (index, pixel) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        let x = (index as u32 % width) as f32 + 0.5;
        let y = (index as u32 / width) as f32 + 0.5;
        let distance = (x - center.0).hypot(y - center.1);
        let outline = (0.21 * size + 0.5 - distance).clamp(0.0, 1.0);
        if outline == 0.0 {
            continue;
        }
        let red = (0.16 * size + 0.5 - distance).clamp(0.0, 1.0);
        let background = (1.0 - outline) * f32::from(pixel[3]) / 255.0;
        let alpha = outline + background;
        for (channel, red_value) in pixel[..3].iter_mut().zip([237.0, 66.0, 69.0]) {
            let color =
                red * red_value + (outline - red) * 255.0 + background * f32::from(*channel);
            *channel = (color / alpha).round() as u8;
        }
        pixel[3] = (255.0 * alpha).round() as u8;
    }

    Image::new_owned(rgba, width, height)
}

#[tauri::command]
pub(crate) fn set_tray_unread(app: AppHandle, unread: bool) -> Result<(), String> {
    set_unread(&app, unread)
}

pub(crate) fn set_unread(app: &AppHandle, unread: bool) -> Result<(), String> {
    let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) else {
        return Ok(());
    };
    let base = app.default_window_icon().ok_or("Missing default icon")?;
    let icon = if unread {
        unread_icon(base)
    } else {
        base.clone()
    };
    // Windows keeps a hidden tray icon registered. Updating it without changing
    // visibility also gives it the right mark if the tray setting is re-enabled.
    tray.set_icon(Some(icon)).map_err(|error| error.to_string())
}
