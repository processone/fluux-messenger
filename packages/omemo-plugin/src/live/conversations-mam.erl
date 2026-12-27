%% Loaded by file:script only in the disposable Conversations fixture.
%% Record delivery IDs and list-read markers, never stanzas, bodies or key material.
Host = <<"localhost">>,
Record = fun(Kind, User, Message) ->
    case fxml:get_subtag_with_xmlns(Message, <<"encrypted">>, <<"eu.siacs.conversations.axolotl">>) of
        false -> ok;
        _ ->
            Id = fxml:get_tag_attr_s(<<"id">>, Message),
            ok = file:write_file("delivery.ids", [Kind, " ", User, " ", Id, "\n"], [append])
    end
end,
%% Delay only the peer's first protected text, before routing or archiving.
Hold = fun(<<"sender">>, Message) ->
    case filelib:is_regular("legacy.hold") andalso
         fxml:get_subtag_with_xmlns(Message, <<"encrypted">>, <<"eu.siacs.conversations.axolotl">>) of
        false -> ok;
        Encrypted ->
            case fxml:get_subtag(Encrypted, <<"payload">>) of
                false -> ok;
                _ ->
                    ok = file:rename("legacy.hold", "legacy.held"),
                    Wait = fun Loop(0) -> error(legacy_release_timeout);
                               Loop(N) ->
                                   case filelib:is_regular("legacy.release") of
                                       true -> ok;
                                       false -> timer:sleep(50), Loop(N - 1)
                                   end
                           end,
                    %% Two packaged desktops may need to relaunch and rotate.
                    Wait(4800)
            end
    end;
    (_, _) -> ok
end,
Delivery = fun({Pkt, _} = Acc) when element(1, Pkt) =:= message ->
                  case xmpp:get_to(Pkt) of
                      undefined -> ok;
                      To ->
                          {User, _, _} = jid:tolower(To),
                          Encoded = xmpp:encode(Pkt),
                          Hold(User, Encoded),
                          case fxml:get_subtag(Encoded, <<"body">>) =/= false orelse
                               fxml:get_subtag(Encoded, <<"encrypted">>) =/= false of
                              true -> ok = file:write_file("delivery.ids", [<<"content ">>, User, <<" 1\n">>], [append]);
                              false -> ok
                          end,
                          case ejabberd_sm:get_user_resources(User, Host) of
                              [] -> Record("offline", User, Encoded);
                              _ -> Record("online", User, Encoded)
                          end
                  end,
                  Acc;
             ({Pkt, #{user := <<"sender">>}} = Acc) when element(1, Pkt) =:= iq ->
                  %% Confirm that the desktop actually queried the device list
                  %% after a fixture event, independently of any later send.
                  case xmpp:get_to(Pkt) of
                      undefined -> ok;
                      To ->
                          Node = fxml:get_path_s(xmpp:encode(Pkt), [{elem, <<"pubsub">>},
                              {elem, <<"items">>}, {attr, <<"node">>}]),
                          case {jid:tolower(To), Node} of
                              {{<<"legacy">>, Host, _}, <<"eu.siacs.conversations.axolotl.devicelist">>} ->
                                  ok = file:write_file("delivery.ids", <<"list-read sender legacy\n">>, [append]);
                              _ -> ok
                          end
                  end,
                  Acc;
             (Acc) -> Acc
          end,
%% Gajim sends key transport immediately after bundle discovery.
%% Simulate loss of these controls so the first text still uses a prekey.
Transport = fun({Pkt, #{user := <<"sender">>}} = Acc) when element(1, Pkt) =:= message ->
                    case filelib:is_regular("legacy.hold") andalso
                         fxml:get_subtag_with_xmlns(xmpp:encode(Pkt), <<"encrypted">>, <<"eu.siacs.conversations.axolotl">>) of
                        false -> Acc;
                        Encrypted ->
                            case fxml:get_subtag(Encrypted, <<"payload">>) of
                                false -> {drop, element(2, Acc)};
                                _ -> Acc
                            end
                    end;
               (Acc) -> Acc
            end,
case filelib:is_regular("legacy.transport") of
    true -> ok = ejabberd_hooks:add(c2s_filter_send, Host, Transport, 80);
    false -> ok
end,
Archive = fun({Pkt, #{user := User}} = Acc) when element(1, Pkt) =:= message ->
                  case {User, fxml:get_tag_attr_s(<<"id">>, xmpp:encode(Pkt))} of
                      {<<"sender">>, <<"list-event-", _/binary>> = EventId} ->
                          ok = file:write_file("delivery.ids", ["list-event sender ", EventId, "\n"], [append]);
                      _ -> ok
                  end,
                  case fxml:get_subtag_with_xmlns(xmpp:encode(Pkt), <<"result">>, <<"urn:xmpp:mam:2">>) of
                      false -> ok;
                      Result ->
                          Forward = fxml:get_subtag(Result, <<"forwarded">>),
                          Record("mam", User, fxml:get_subtag(Forward, <<"message">>))
                  end,
                  Acc;
             (Acc) -> Acc
          end,
ok = ejabberd_hooks:add(user_send_packet, Host, Delivery, 90),
ok = ejabberd_hooks:add(c2s_filter_send, Host, Archive, 90).
