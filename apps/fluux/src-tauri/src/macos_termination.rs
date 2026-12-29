use std::{
    mem,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, OnceLock,
    },
    time::Instant,
};

use block2::{DynBlock, RcBlock};
use core_foundation::{
    base::{CFTypeRef, TCFType},
    runloop::{CFRunLoop, CFRunLoopRef, CFRunLoopWakeUp},
};
use dispatch2::{
    _dispatch_source_type_timer, dispatch_source_timer_flags_t, DispatchObject, DispatchQoS,
    DispatchQueue, DispatchRetained, DispatchSource, DispatchTime, GlobalQueueIdentifier,
};
use objc2::{
    ffi,
    rc::autoreleasepool,
    runtime::{AnyObject, Imp, Sel},
    sel, MainThreadMarker,
};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply, NSModalPanelRunLoopMode};
use objc2_foundation::{NSArray, NSRunLoopCommonModes};

use super::GRACEFUL_SHUTDOWN_TIMEOUT;

const IDLE: u8 = 0;
const WAITING: u8 = 1;
const REPLIED: u8 = 2;

#[derive(Default)]
struct DeferredQuit(AtomicU8);

impl DeferredQuit {
    const fn new() -> Self {
        Self(AtomicU8::new(IDLE))
    }

    fn request(&self, begin: impl FnOnce()) -> NSApplicationTerminateReply {
        match self
            .0
            .compare_exchange(IDLE, WAITING, Ordering::Relaxed, Ordering::Relaxed)
        {
            Ok(_) => begin(),
            Err(REPLIED) => return NSApplicationTerminateReply::TerminateNow,
            Err(_) => {}
        }
        NSApplicationTerminateReply::TerminateLater
    }

    fn reply(&self, accept: impl FnOnce()) {
        if self
            .0
            .compare_exchange(WAITING, REPLIED, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            accept();
        }
    }

    fn owns_exit(&self) -> bool {
        self.0.load(Ordering::Relaxed) != IDLE
    }
}

struct Shutdown {
    deadline: Arc<OnceLock<Instant>>,
    begin: Box<dyn Fn() + Send + Sync>,
}

static SHUTDOWN: OnceLock<Shutdown> = OnceLock::new();
static DEFERRED: DeferredQuit = DeferredQuit::new();
static FALLBACK: OnceLock<DispatchRetained<DispatchSource>> = OnceLock::new();
static TAURI_EXIT: OnceLock<DispatchRetained<DispatchSource>> = OnceLock::new();

pub(super) fn install(
    deadline: Arc<OnceLock<Instant>>,
    begin: impl Fn() + Send + Sync + 'static,
) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let app = NSApplication::sharedApplication(mtm);
    let Some(delegate) = app.delegate() else {
        return false;
    };
    let selector = sel!(applicationShouldTerminate:);
    // Extend Tao's existing delegate, leaving its termination notification and
    // all other methods in place. Never replace a method supplied by Tao.
    let added = unsafe {
        let class = ffi::object_getClass(std::ptr::from_ref(&*delegate).cast());
        if !ffi::class_getInstanceMethod(class, selector).is_null() {
            return false;
        }
        type ShouldTerminate = unsafe extern "C-unwind" fn(
            &AnyObject,
            Sel,
            &NSApplication,
        ) -> NSApplicationTerminateReply;
        // NSApplicationTerminateReply is NSUInteger on the supported 64-bit targets.
        ffi::class_addMethod(
            class.cast_mut(),
            selector,
            mem::transmute::<ShouldTerminate, Imp>(should_terminate),
            c"Q@:@".as_ptr(),
        )
        .as_bool()
    };
    if !added
        || SHUTDOWN
            .set(Shutdown {
                deadline,
                begin: Box::new(begin),
            })
            .is_err()
    {
        return false;
    }
    // Refresh AppKit's delegate capabilities without losing the Tao delegate.
    app.setDelegate(None);
    app.setDelegate(Some(&delegate));
    true
}

unsafe extern "C-unwind" fn should_terminate(
    _: &AnyObject,
    _: Sel,
    _: &NSApplication,
) -> NSApplicationTerminateReply {
    let Some(shutdown) = SHUTDOWN.get() else {
        return NSApplicationTerminateReply::TerminateNow;
    };
    DEFERRED.request(|| {
        let deadline = Instant::now() + GRACEFUL_SHUTDOWN_TIMEOUT;
        let first = shutdown.deadline.set(deadline).is_ok();
        let deadline = shutdown.deadline.get().copied().unwrap_or(deadline);
        FALLBACK
            .get_or_init(|| strict_deadline_timer(deadline, || schedule_appkit_reply("fallback")))
            .activate();
        tracing::debug!("AppKit termination deferred for graceful shutdown");
        if first {
            (shutdown.begin)();
        }
    })
}

fn strict_deadline_timer(
    deadline: Instant,
    fire: impl Fn() + Send + Sync + 'static,
) -> DispatchRetained<DispatchSource> {
    // Ordinary sleeps and run-loop timers can add coalescing delay. The
    // strict timer uses zero leeway without cutting short renderer cleanup.
    let queue = DispatchQueue::global_queue(GlobalQueueIdentifier::QualityOfService(
        DispatchQoS::UserInitiated,
    ));
    let timer = unsafe {
        DispatchSource::new(
            std::ptr::addr_of!(_dispatch_source_type_timer).cast_mut(),
            0,
            dispatch_source_timer_flags_t::DISPATCH_TIMER_STRICT.0 as usize,
            Some(&queue),
        )
    };
    let block = RcBlock::new(move || {
        let offset = deadline_offset_ns(Instant::now(), deadline);
        // Act before logging: writing a debug line from this queue's thread
        // took 7 to 13 ms in live quits, which delayed the exit and the reply.
        fire();
        tracing::debug!(deadline_offset_ns = offset, "Quit deadline timer fired");
    });
    unsafe { timer.set_event_handler_with_block(RcBlock::as_ptr(&block)) };
    let remaining = deadline.saturating_duration_since(Instant::now());
    let start = DispatchTime::try_from(remaining).expect("quit delay is at most two seconds");
    timer.set_timer(start, DispatchTime::FOREVER.0, 0);
    timer
}

/// Nanoseconds from `deadline` to `now`, negative when `now` comes first.
fn deadline_offset_ns(now: Instant, deadline: Instant) -> i64 {
    match now.checked_duration_since(deadline) {
        Some(late) => late.as_nanos() as i64,
        None => -((deadline - now).as_nanos() as i64),
    }
}

/// Runs the forced Tauri exit for app-menu Quit and Command-Q at the shared
/// deadline. Only the first call arms a timer, so that deadline never moves.
/// The timer stays in a static: releasing the last reference to a dispatch
/// source frees its handler before it fires.
pub(super) fn exit_at(deadline: Instant, exit: impl Fn() + Send + Sync + 'static) {
    TAURI_EXIT
        .get_or_init(|| strict_deadline_timer(deadline, exit))
        .activate();
}

extern "C-unwind" {
    fn CFRunLoopPerformBlock(run_loop: CFRunLoopRef, modes: CFTypeRef, block: &DynBlock<dyn Fn()>);
}

fn queue_in_termination_modes(run_loop: &CFRunLoop, finish: impl Fn() + Send + Sync + 'static) {
    let block = RcBlock::new(finish);
    // AppKit may run a modal loop after NSTerminateLater. Core Foundation can
    // post to that loop from the watchdog thread; NSRunLoop is thread-bound.
    autoreleasepool(|_| unsafe {
        let modes = NSArray::from_slice(&[NSRunLoopCommonModes, NSModalPanelRunLoopMode]);
        // NSArray bridges to CFArray; CFRunLoopPerformBlock copies the block.
        CFRunLoopPerformBlock(
            run_loop.as_concrete_TypeRef(),
            std::ptr::from_ref(&*modes).cast(),
            &block,
        );
        CFRunLoopWakeUp(run_loop.as_concrete_TypeRef());
    });
}

fn schedule_appkit_reply(reason: &'static str) {
    // Keep the reply outside the delegate and IPC callbacks, even when they
    // already run on the main thread.
    queue_in_termination_modes(&CFRunLoop::get_main(), move || reply_to_appkit(reason));
}

pub(super) fn owns_exit() -> bool {
    DEFERRED.owns_exit()
}

pub(super) fn complete_pending() -> bool {
    if !owns_exit() {
        return false;
    }
    schedule_appkit_reply("frontend acknowledgement");
    true
}

fn reply_to_appkit(reason: &str) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    DEFERRED.reply(|| {
        if let Some(timer) = FALLBACK.get() {
            timer.cancel();
        }
        tracing::debug!(%reason, "AppKit termination accepted");
        NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(true);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_foundation::{NSDate, NSPort, NSRunLoop};
    use std::{cell::Cell, sync::mpsc, time::Duration};

    #[test]
    fn system_quit_starts_once_and_only_replies_after_cleanup_or_fallback() {
        let quit = DeferredQuit::default();
        let cleanups = Cell::new(0);
        let replies = Cell::new(0);
        let clean_up = || cleanups.set(cleanups.get() + 1);
        let accept = || replies.set(replies.get() + 1);

        // The Dock and system must keep waiting on the same cleanup after a repeated request.
        quit.reply(accept);
        assert_eq!(replies.get(), 0);
        assert_eq!(
            quit.request(clean_up),
            NSApplicationTerminateReply::TerminateLater
        );
        assert_eq!(
            quit.request(clean_up),
            NSApplicationTerminateReply::TerminateLater
        );
        assert_eq!(cleanups.get(), 1);
        assert_eq!(replies.get(), 0);
        quit.reply(accept);
        quit.reply(accept);
        assert_eq!(replies.get(), 1);
        assert_eq!(
            quit.request(clean_up),
            NSApplicationTerminateReply::TerminateNow
        );
        assert_eq!(cleanups.get(), 1);
    }

    #[test]
    fn native_quit_timer_preserves_the_cleanup_window() {
        let deadline = Instant::now() + Duration::from_millis(100);
        let (send, receive) = mpsc::channel();
        let timer = strict_deadline_timer(deadline, move || {
            let _ = send.send(Instant::now());
        });
        timer.activate();
        let fired_at = receive.recv_timeout(Duration::from_secs(2));
        timer.cancel();
        assert!(fired_at.expect("the queued fallback did not run") >= deadline);
    }

    #[test]
    fn menu_quit_exit_fallback_fires_after_scheduling_returns() {
        // The menu Quit and Command-Q fallback must still exit when the
        // interface never acknowledges, and not before its deadline.
        let deadline = Instant::now() + Duration::from_millis(100);
        let (send, receive) = mpsc::channel();
        exit_at(deadline, move || {
            let _ = send.send(Instant::now());
        });
        let fired_at = receive.recv_timeout(Duration::from_secs(2));
        assert!(fired_at.expect("the exit fallback never fired") >= deadline);
    }

    #[test]
    fn quit_deadline_offset_reads_an_early_callback_as_negative() {
        // The live fallback checks read this offset: an early callback must
        // not pass for an on-time one.
        let deadline = Instant::now() + Duration::from_millis(5);
        let early = deadline - Duration::from_nanos(1_500);
        let late = deadline + Duration::from_micros(75);
        assert_eq!(deadline_offset_ns(early, deadline), -1_500);
        assert_eq!(deadline_offset_ns(late, deadline), 75_000);
    }

    #[test]
    fn native_quit_reply_runs_in_appkits_termination_mode() {
        autoreleasepool(|_| {
            let run_loop = NSRunLoop::currentRunLoop();
            let modal_mode = unsafe { NSModalPanelRunLoopMode };
            // AppKit's modal loop normally has input sources. Add a port so
            // this isolated modal mode can run without opening any windows.
            let port = NSPort::port();
            unsafe { run_loop.addPort_forMode(&port, modal_mode) };
            let (send, receive) = mpsc::channel();
            let target = CFRunLoop::get_current();
            std::thread::scope(|scope| {
                scope.spawn(move || {
                    queue_in_termination_modes(&target, move || {
                        let current = CFRunLoop::get_current();
                        let _ = send.send(current.current_mode());
                        current.stop();
                    });
                });
                run_loop.runMode_beforeDate(modal_mode, &NSDate::dateWithTimeIntervalSinceNow(1.0));
            });
            unsafe { run_loop.removePort_forMode(&port, modal_mode) };
            assert_eq!(
                receive.try_recv().ok().flatten().as_deref(),
                Some(modal_mode.to_string().as_str())
            );
        });
    }
}
