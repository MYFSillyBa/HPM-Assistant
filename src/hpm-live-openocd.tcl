# Physical RISC-V Debug Module SBA. All operations run as one Tcl request.
# The commands below never invoke target code or change hart run control.
proc hpm_dmi_read {name reg} {
    set value [$name riscv dmi_read $reg]
    return [expr {$value & 0xffffffff}]
}

proc hpm_dmi_write {name reg value} {
    $name riscv dmi_write $reg $value
}

proc hpm_sba_wait {name} {
    for {set i 0} {$i < 128} {incr i} {
        set value [hpm_dmi_read $name 0x38]
        if {($value & 0x200000) == 0} {
            return $value
        }
        after 1
    }
    error "SBA busy timeout"
}

proc hpm_sba_check {value} {
    if {($value & 0x407000) != 0} {
        error [format "SBA bus error (SBCS 0x%08x)" $value]
    }
}

proc hpm_sba_address {name addressBits address} {
    if {$addressBits > 96} {hpm_dmi_write $name 0x37 0}
    if {$addressBits > 64} {hpm_dmi_write $name 0x3b 0}
    if {$addressBits > 32} {hpm_dmi_write $name 0x3a 0}
    hpm_dmi_write $name 0x39 $address
}

proc hpm_sba_transfer {name action address width value} {
    set previous [hpm_sba_wait $name]
    set addressBits [expr {($previous >> 5) & 127}]
    if {($previous >> 29) != 1 || $addressBits < 32} {
        error "Target does not report RV32 system bus access"
    }
    switch -- $width {
        1 {set encoding 0}
        2 {set encoding 1}
        4 {set encoding 2}
        default {error "Unsupported SBA access width"}
    }
    if {($previous & (1 << $encoding)) == 0 || ($address % $width) != 0 || $address < 0 || $address > 0xffffffff} {
        error "SBA width, address or alignment is unsupported"
    }
    set ctrl [expr {$encoding << 17}]
    set saved [expr {$previous & 0x1f8000}]
    set status [catch {
        if {$action eq "read"} {
            if {$value < 1 || $value * $width > 256 || $address + $value * $width > 0x100000000} {
                error "Invalid SBA read length"
            }
            set ctrl [expr {$ctrl | 0x100000}]
            if {$value > 1} {set ctrl [expr {$ctrl | 0x18000}]}
            hpm_dmi_write $name 0x38 [expr {$ctrl | 0x407000}]
            hpm_sba_address $name $addressBits $address
            set results {}
            for {set i 0} {$i < $value} {incr i} {
                hpm_sba_check [hpm_sba_wait $name]
                # Suppress the read-on-data trigger on the final word.
                if {$value > 1 && $i == $value - 1} {
                    hpm_dmi_write $name 0x38 [expr {$ctrl & ~0x8000}]
                }
                set word [hpm_dmi_read $name 0x3c]
                lappend results [format "0x%x" [expr {$word & ((1 << (8 * $width)) - 1)}]]
            }
            set results
        } elseif {$action eq "write"} {
            if {$value < 0 || $value >= (1 << (8 * $width))} {error "Invalid SBA write value"}
            hpm_dmi_write $name 0x38 [expr {$ctrl | 0x407000}]
            hpm_sba_address $name $addressBits $address
            hpm_dmi_write $name 0x3c $value
            hpm_sba_check [hpm_sba_wait $name]
            set results ""
        } else {
            error "Invalid SBA operation"
        }
    } message]
    set restore [catch {
        hpm_sba_wait $name
        hpm_dmi_write $name 0x38 [expr {$saved | 0x407000}]
    } restore_message]
    if {$status} {error $message}
    if {$restore} {error $restore_message}
    return $message
}

proc hpm_live_targets {} {
    set result {}
    foreach name [target names] {
        if {[catch {$name cget -coreid} core] == 0 && ($core eq "0" || $core eq "1")} {
            lappend result "$core:$name"
        }
    }
    return "OK [join $result { }]"
}

proc hpm_live {name action args} {
    set status [catch {
        if {$action eq "probe" && [llength $args] == 0} {
            format "0x%08x %s" [hpm_dmi_read $name 0x38] [$name curstate]
        } elseif {($action eq "read" || $action eq "write") && [llength $args] == 3} {
            hpm_sba_transfer $name $action {*}$args
        } else {
            error "Invalid HPM live command"
        }
    } message]
    if {$status} {return "ERR $message"}
    return "OK $message"
}
