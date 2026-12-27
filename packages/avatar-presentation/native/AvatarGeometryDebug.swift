import AppKit

@MainActor
private final class GeometryOutlineView:NSView {
    var outlines:[(rect:NSRect,dock:Bool,selected:Bool)]=[]
    var floor:NSRect?
    override var isOpaque:Bool {false}
    override func draw(_ dirtyRect:NSRect){
        for outline in outlines {
            (outline.selected ? NSColor.systemGreen : outline.dock ? NSColor.systemPink : NSColor.systemCyan).withAlphaComponent(0.8).setStroke()
            let path=NSBezierPath(rect:outline.rect);path.lineWidth=2;path.stroke()
            let edge=NSBezierPath();edge.move(to:NSPoint(x:outline.rect.minX,y:outline.rect.maxY));edge.line(to:NSPoint(x:outline.rect.maxX,y:outline.rect.maxY));edge.lineWidth=outline.selected ? 5 : 3;edge.stroke()
        }
        if let floor {NSColor.systemOrange.setStroke();let line=NSBezierPath();line.move(to:NSPoint(x:floor.minX,y:floor.minY+2));line.line(to:NSPoint(x:floor.maxX,y:floor.minY+2));line.lineWidth=3;line.stroke()}
    }
}
/// Independent AppKit drawing only: no WebView, host, AX observer, or input interception.
@MainActor
final class AvatarGeometryDebug {
    private var panels:[NSPanel]=[]
    private var frames:[NSRect]=[]
    func update(windows:[(id:Int,rect:NSRect,dock:Bool)],selected:Int?,floor:Bool){
        let screens=NSScreen.screens;let next=screens.map(\.frame)
        if frames != next {
            dispose();frames=next
            for screen in screens {
                let panel=NSPanel(contentRect:screen.frame,styleMask:[.borderless,.nonactivatingPanel],backing:.buffered,defer:false)
                panel.isReleasedWhenClosed=false;panel.isOpaque=false;panel.backgroundColor = .clear;panel.hasShadow=false;panel.hidesOnDeactivate=false;panel.ignoresMouseEvents=true;panel.level = .floating
                panel.collectionBehavior=[.canJoinAllSpaces,.fullScreenAuxiliary,.stationary,.ignoresCycle]
                panel.contentView=GeometryOutlineView(frame:NSRect(origin:.zero,size:screen.frame.size));panels.append(panel)
            }
        }
        for (index,panel) in panels.enumerated(){
            let frame=frames[index];guard let view=panel.contentView as? GeometryOutlineView else {continue}
            view.outlines=windows.filter{$0.rect.intersects(frame)}.map{(NSRect(x:$0.rect.minX-frame.minX,y:$0.rect.minY-frame.minY,width:$0.rect.width,height:$0.rect.height),$0.dock,$0.id==selected)}
            view.floor=floor ? NSRect(origin:.zero,size:frame.size) : nil;view.needsDisplay=true;panel.orderFrontRegardless()
        }
    }
    func hide(){for panel in panels{panel.orderOut(nil)}}
    func dispose(){for panel in panels{panel.orderOut(nil);panel.close()};panels=[];frames=[]}
}
