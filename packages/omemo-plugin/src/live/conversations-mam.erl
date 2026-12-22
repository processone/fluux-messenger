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
Delivery = fun({Pkt, _} = Acc) when element(1, Pkt) =:= message ->
                  case xmpp:get_to(Pkt) of
                      undefined -> ok;
                      To ->
                          {User, _, _} = jid:tolower(To),
                          Encoded = xmpp:encode(Pkt),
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
